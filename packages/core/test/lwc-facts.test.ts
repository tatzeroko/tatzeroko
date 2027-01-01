// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the scripts under test hold template literals
import { describe, expect, it } from "vitest";
import { blankComments, lwcApi, lwcImports, lwcTags } from "../src/lwc/facts";

const members = (body: string) =>
	lwcApi(`class A {\n${body}\n  @api recordId;\n}`).map(({ name }) => name);
const modules = (script: string) => lwcImports(script).map((i) => i.module);
const tags = (html: string) => lwcTags(html).map(({ module }) => module);

describe("template literals in scripts", () => {
	it("reads no member or import from the text of a nested template", () => {
		expect(members("x = `${a ? `@api ghost;` : ''}`;")).toEqual(["recordId"]);
		expect(modules("x = `${a ? `; import g from 'c/ghost'` : ''}`;")).toEqual(
			[],
		);
	});

	it("reads an import inside a substitution, which is code", () => {
		expect(modules("x = `${await import('c/real')}`;")).toEqual(["c/real"]);
	});

	it.each([
		"x = `${a ? `http://x` : ''}`;",
		"x = `${ {b: '}'}.b }`;",
		"x = `${ /}/.test(s) }`;",
		"x = `\\${not`;",
	])("keeps what follows %s", (body) => {
		expect(members(body)).toEqual(["recordId"]);
	});
});

describe("a regular expression after a condition", () => {
	it.each([
		"m(s) { if (s) /[/*]/.test(s); }",
		"m(s) { while (f(s)) /'/.test(s); }",
		'm(s) { for (const c of s) /"/.test(c); }',
	])("is not read as a comment or string: %s", (body) => {
		expect(members(body)).toEqual(["recordId"]);
	});

	it("leaves a division after other parentheses as it is", () => {
		expect(members("y = (a) / 2; z = '/';")).toEqual(["recordId"]);
		expect(members("y = f(a) / 2; // @api ghost")).toEqual(["recordId"]);
	});
});

describe("@api in regular expression literals", () => {
	it("does not read regular expression text as a component member", () => {
		const script = `export default class Example {
			pattern = /@api bogus/;
			@api actual;
		}`;

		expect(lwcApi(script).map(({ name }) => name)).toEqual(["actual"]);
	});
});

describe("comment marks in templates", () => {
	it("is text inside an attribute value", () => {
		expect(tags("<div title='<!--'></div><c-a></c-a>")).toEqual(["c/a"]);
	});

	it("still hides the tags of a comment, closed or not", () => {
		expect(tags("<!-- <c-x></c-x> --><c-a></c-a><!-- <c-y>")).toEqual(["c/a"]);
		expect(tags("<p><!--<c-x>--></p>")).toEqual([]);
	});
});

describe("blankComments", () => {
	it("keeps every other character, through braces that close no template", () => {
		const script =
			"f({ a: `x ${ {b: '//'}.b } /* y */` }); // z\n} /re}/ /*w*/";

		expect(blankComments(script)).toBe(
			"f({ a: `x ${ {b: '//'}.b } /* y */` });     \n} /re}/      ",
		);
		expect(blankComments(script, true)).toBe(
			"f({ a: `  ${ {b: '  '}.b }        ` });     \n} /re}/      ",
		);
	});
});
