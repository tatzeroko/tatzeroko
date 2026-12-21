import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import {
	lwcApi,
	lwcTags,
	propertyOfAttribute,
} from "../../../core/src/lwc/facts";
import { createWorkspace } from "./host";

const CHILD = `import { LightningElement, api } from "lwc";
// @api commented
const s = "@api inString";
export default class ChildItem extends LightningElement {
	@api recordId;
	@api
	get label() { return this._label; }
	set label(value) { this._label = value; }
	@api async refresh() {}
	internal;
}
`;

const PARENT = `<template>
	<c-child-item record-id={id} label="a > b" class="x" onclick={go} data-x="1" internal="no"></c-child-item>
	<c-child-item lwc:spread={props}></c-child-item>
	<!-- <c-child-item record-id={commented}></c-child-item> -->
	<c-other record-id={id}></c-other>
</template>`;

function workspace() {
	const files: Record<string, string> = {
		"/w/app/lwc/childItem/childItem.js": CHILD,
		"/w/app/lwc/parent/parent.html": PARENT,
		"/w/app/lwc/parent/parent.js":
			"import { LightningElement } from 'lwc';\nexport default class P extends LightningElement {}",
		"/w/app/lwc/other/other.js":
			"import { LightningElement, api } from 'lwc';\nexport default class O extends LightningElement { @api recordId; }",
	};
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	for (const [file, text] of Object.entries(files)) ws.update(file, text);
	return { ws, files };
}

const at = (text: string, needle: string, delta = 0) =>
	text.indexOf(needle) + delta;

describe("component facts", () => {
	it("finds @api members, not in comments or strings", () => {
		expect(
			lwcApi(CHILD).map((a) => CHILD.slice(a.offset, a.offset + a.length)),
		).toEqual(["recordId", "label", "refresh"]);
	});

	it("gives each member the whole declaration it is the name of", () => {
		const declared = (text: string) =>
			lwcApi(text).map((api) =>
				api.declaration
					? text.slice(
							api.declaration.offset,
							api.declaration.offset + api.declaration.length,
						)
					: undefined,
			);
		expect(declared(CHILD)).toEqual([
			"@api recordId;",
			"@api\n\tget label() { return this._label; }",
			"@api async refresh() {}",
		]);
		// Initialisers end at their semicolon, bodies at their closing brace.
		const forms = `class P extends LightningElement {
	@api field;
	@api initialized = { nested: [1, 2] };
	@api arrow = () => { return 1; };
	@api described = /* ; */ { a: 1 };
	@api pattern = /;/;
	@api async work() { if (1 < 2) { return 1; } }
	@api get value() { return 1; }
	@api set value(next) { this._value = next; }
}`;
		expect(declared(forms)).toEqual([
			"@api field;",
			"@api initialized = { nested: [1, 2] };",
			"@api arrow = () => { return 1; };",
			"@api described = /* ; */ { a: 1 };",
			"@api pattern = /;/;",
			"@api async work() { if (1 < 2) { return 1; } }",
			"@api get value() { return 1; }",
			"@api set value(next) { this._value = next; }",
		]);
		// A declaration whose end the text does not give is not guessed, and
		// is not run into the member after it.
		expect(declared("class P {\n\t@api unfinished\n}")).toEqual([undefined]);
		expect(declared("class P {\n\t@api unfinished\n\tother = 1;\n}")).toEqual([
			undefined,
		]);
	});

	it("reads attributes of tags, also while one is being typed", () => {
		expect(
			lwcTags(PARENT)[0].attributes.map((a) =>
				PARENT.slice(a.offset, a.offset + a.name.length),
			),
		).toEqual(["record-id", "label", "class", "onclick", "data-x", "internal"]);
		expect(lwcTags("<c-a b={x} c").map((t) => t.attributes)).toEqual([
			[
				{ name: "b", offset: 5 },
				{ name: "c", offset: 11 },
			],
		]);
	});

	it("reads tags only where a tag starts, not inside attribute values", () => {
		const read = (html: string) =>
			lwcTags(html).map((tag) => [
				html.slice(tag.offset, tag.offset + tag.length),
				tag.attributes.map(({ name }) => name),
			]);
		// Double- and single-quoted values, on any element.
		expect(read(`<div title="<c-fake>"></div><c-real></c-real>`)).toEqual([
			["c-real", []],
		]);
		expect(
			read(`<div data-x='<c-fake a="1">'></div><c-real></c-real>`),
		).toEqual([["c-real", []]]);
		expect(
			read(
				`<lightning-card title="a > b <c-fake>"><c-real></c-real></lightning-card>`,
			),
		).toEqual([["c-real", []]]);
		// Unquoted, and across lines.
		expect(read("<div title=<c-fake>x</div><c-real></c-real>")).toEqual([
			["c-real", []],
		]);
		expect(
			read(`<div class="a\n  <c-fake>\n  b"></div>\n<c-real x={y}></c-real>`),
		).toEqual([["c-real", ["x"]]]);
		// A real tag keeps its offset and attributes, and what follows it is read.
		const html = `<template><c-real title="<c-fake>" record-id={id}></c-real><c-next/></template>`;
		expect(lwcTags(html)).toEqual([
			expect.objectContaining({
				module: "c/real",
				offset: html.indexOf("c-real"),
				attributes: [
					{ name: "title", offset: html.indexOf("title") },
					{ name: "record-id", offset: html.indexOf("record-id") },
				],
			}),
			expect.objectContaining({
				module: "c/next",
				offset: html.indexOf("c-next"),
			}),
		]);
	});

	it("reads half-typed templates as an HTML parser would", () => {
		const modules = (html: string) => lwcTags(html).map((tag) => tag.module);
		expect(modules("<c-a></c-a><")).toEqual(["c/a"]);
		expect(modules("<div></div><c-rea")).toEqual(["c/rea"]);
		expect(modules("<p>1 < 2</p><c-real></c-real>")).toEqual(["c/real"]);
		// A value whose quote is not closed yet runs to the next such quote.
		expect(
			modules(`<div title="abc\n<c-hidden></c-hidden>\n<c-x y="1"></c-x>`),
		).toEqual([]);
		// So does a start tag whose `>` is not typed yet.
		expect(modules(`<div title="abc"\n<c-real></c-real>`)).toEqual([]);
	});

	it("maps attributes to the properties they set, but not HTML's own", () => {
		expect(propertyOfAttribute("record-id")).toBe("recordId");
		expect(propertyOfAttribute("label")).toBe("label");
		// HTML's global attributes set a component's members of that name too.
		expect(propertyOfAttribute("title")).toBe("title");
		expect(propertyOfAttribute("tabindex")).toBe("tabIndex");
		expect(propertyOfAttribute("aria-describedby")).toBe("ariaDescribedBy");
		expect(propertyOfAttribute("for")).toBe("htmlFor");
		for (const name of ["class", "style", "slot", "key", "exportparts"])
			expect(propertyOfAttribute(name)).toBeUndefined();
		for (const name of ["onclick", "data-x", "lwc:if", "for:each"])
			expect(propertyOfAttribute(name)).toBeUndefined();
	});
});

describe("@api in templates", () => {
	it("goes from an attribute to the member it sets", () => {
		const { ws } = workspace();
		const go = (needle: string, delta = 1) =>
			ws
				.definitions(
					"/w/app/lwc/parent/parent.html",
					PARENT,
					at(PARENT, needle, delta),
				)
				.map(
					(s) =>
						`${s.file.split("/").pop()}:${CHILD.slice(s.offset, s.offset + s.length)}`,
				);
		expect(go("record-id")).toEqual(["childItem.js:recordId"]);
		expect(go('label="')).toEqual(["childItem.js:label"]);
		// HTML's own attributes, and fields that are not public, lead nowhere.
		expect(go('class="')).toEqual([]);
		expect(go("internal=")).toEqual([]);
	});

	it("lists the attributes that set a member, and spreads as undecided", async () => {
		const { ws, files } = workspace();
		const report = await ws.references(
			"/w/app/lwc/childItem/childItem.js",
			CHILD,
			at(CHILD, "recordId", 2),
			async (file) => files[file],
		);
		expect(
			report.references.map((r) => PARENT.slice(r.offset, r.offset + r.length)),
		).toEqual(["record-id"]);
		expect(report.references[0].offset).toBe(at(PARENT, "record-id"));
		expect(report.undecided).toEqual([
			{
				file: "/w/app/lwc/parent/parent.html",
				offset: at(PARENT, "lwc:spread"),
				length: "lwc:spread".length,
			},
		]);
		// Scripts may set it too.
		expect(report.complete).toBe(false);
	});
});
