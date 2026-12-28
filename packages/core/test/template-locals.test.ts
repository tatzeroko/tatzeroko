import { describe, expect, it } from "vitest";
import { HostWorkspace, parseProject, WorkspaceModel } from "../src";

const workspace = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
workspace.setModel(
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
	]),
);
const file = "/w/app/lwc/list/list.html";
const start = "<template for:each={rows} for:item=\"row\" for:index='i'>";
const end = "</template>";
const read = async () => undefined;
const definition = (text: string, marker: string) => {
	const offset = text.indexOf(marker);
	expect(offset).toBeGreaterThanOrEqual(0);
	return workspace.definitions(file, text, offset);
};

describe("template loop bindings", () => {
	it("keeps the iterable in the outer scope and restores it after a shadowing loop", async () => {
		const text = `😀${start}<template for:each={row.children} for:item="row"><c-x key={row.id}></c-x>${end}{row.label}${end}{row.outside}`;
		const outer = text.indexOf('"row"') + 1;
		const inner = text.lastIndexOf('"row"') + 1;
		expect(definition(text, "row.children")).toEqual([
			{ file, offset: outer, length: 3 },
		]);
		expect(definition(text, "row.id")).toEqual([
			{ file, offset: inner, length: 3 },
		]);
		expect(definition(text, "row.label")).toEqual([
			{ file, offset: outer, length: 3 },
		]);
		expect(definition(text, "row.outside")).toEqual([]);
		const report = await workspace.references(file, text, outer, read);
		expect(report.references.map((r) => r.offset)).toEqual([
			text.indexOf("row.children"),
			text.indexOf("row.label"),
		]);
	});
	it("handles index, conditions and iterator aliases without treating a property as a binding", async () => {
		const text = `${start}<template lwc:if={row.show}>{i}{row.i}</template><template iterator:entry={row.items}>{entry.value}</template>${end}`;
		expect(definition(text, "row.show")[0]?.offset).toBe(
			start.indexOf('"row"') + 1,
		);
		expect(definition(text, "i}")[0]?.offset).toBe(start.indexOf("'i'") + 1);
		expect(definition(text, "entry.value")[0]?.offset).toBe(
			text.indexOf("entry="),
		);
		expect(
			await workspace.templateHover(
				file,
				text,
				text.indexOf("entry.value"),
				read,
			),
		).toContain("iterator");
		expect(
			workspace.definitions(file, text, text.indexOf("row.i}") + 4),
		).toEqual([]);
	});
	it("excludes comments, literal attributes and incomplete expressions", () => {
		const text = `${start}<!-- {row.skip} --><p title="text {row.literal}">{row.}</p>${end}`;
		for (const marker of ["row.skip", "row.literal", "row.}"])
			expect(definition(text, marker)).toEqual([]);
	});
	it("uses the current unsaved text and refuses ambiguous bindings", () => {
		const text = `${start}{row}`;
		expect(definition(text, "row}")).toHaveLength(1);
		expect(definition(text.replace('"row"', '"child"'), "row}")).toEqual([]);
		expect(definition(text.replace("'i'", "'row'"), "row}")).toEqual([]);
		expect(
			workspace.definitions(
				"/else/lwc/list/list.html",
				text,
				text.indexOf("row}"),
			),
		).toEqual([]);
	});
});

describe("template members of the component class", () => {
	const script = "/w/app/lwc/list/list.js";
	const source = `import { LightningElement, api, wire } from "lwc";
// heading = "not this one";
export default class List extends LightningElement {
	@api rows = [];
	@wire(load, { id: "$recordId", nested: { a: 1 } }) record;
	heading = "Title";
	pattern = /[}]/;
	total = this.rows.length +
		offsetBy;
	get summary() {
		const local = { hidden: 1 };
		return local;
	}
	handlePick(event) {
		this.picked = event;
	}
	static async load() {}
	static renderMode = "light";
}
`;
	const members = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
	members.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	members.update(script, source);
	const template =
		"<template><c-x onpick={handlePick} title={heading}>{heading}{record.data}{summary}{rows}{pattern}{load}{renderMode}{local}{hidden}{offsetBy}{picked}</c-x></template>";
	const target = (marker: string) =>
		members.definitions(file, template, template.indexOf(marker) + 1)[0];

	it("leads to fields, accessors, methods and public members", () => {
		for (const name of [
			"handlePick",
			"heading",
			"record",
			"summary",
			"pattern",
		]) {
			const found = target(`{${name}`);
			expect(found?.file, name).toBe(script);
			expect(
				source.slice(found.offset, found.offset + found.length),
				name,
			).toBe(name);
		}
		expect(target("{heading").offset).toBe(source.indexOf('heading = "Title'));
		expect(target("{rows}").offset).toBe(source.indexOf("rows"));
	});

	it("reads a self-closing tag's value and a subfolder's template", () => {
		const text = "<template><img src={heading}/>{summary}</template>";
		for (const [from, name] of [
			[file, "heading"],
			[file, "summary"],
			["/w/app/lwc/list/templates/other.html", "heading"],
		]) {
			expect(
				members.definitions(from, text, text.indexOf(`{${name}}`) + 1)[0]?.file,
				name,
			).toBe(script);
		}
	});

	it("gives nothing for what the class body does not declare", () => {
		for (const name of [
			"load",
			"renderMode",
			"local",
			"hidden",
			"offsetBy",
			"picked",
		]) {
			expect(target(`{${name}}`), name).toBeUndefined();
		}
	});

	it("shows the declaration and the template's own uses", async () => {
		const at = template.indexOf("{heading}") + 1;
		expect(
			await members.templateHover(file, template, at, async () => source),
		).toContain('heading = "Title";');
		const report = await members.references(file, template, at, read);
		expect(report.references).toHaveLength(2);
		expect(report.complete).toBe(false);
	});

	it("takes only member names from the class body", () => {
		const view = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
		view.setModel(workspace.model);
		view.update(
			script,
			`export default class List extends Mixin(Base, { heading: 1 }) {
    onLoad = async result => { this.x = result; };
    failure = new Error("x");
    flag = this instanceof Base;
    @api
    title;
    @wire(load, { id: 1 }) record
    total = this.rows.length +
        offset;
    result() {}
}`,
		);
		const found = (name: string) =>
			view.definitions(file, `<p>{${name}}</p>`, 4)[0]?.offset;
		for (const name of [
			"onLoad",
			"failure",
			"flag",
			"title",
			"record",
			"total",
		])
			expect(found(name), name).toBeDefined();
		for (const name of ["heading", "Error", "Base", "offset"])
			expect(found(name), name).toBeUndefined();
	});

	it("reads words that are modifiers elsewhere as member names", () => {
		const view = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
		view.setModel(workspace.model);
		view.update(
			script,
			`export default class List {
    get;
    set = 1;
    async() {}
    static = true;
    readonly;
    accessor = 2
    declare
    get
    heading() {}
    static first() {}
    static get second() {}
    static async third() {}
    static
    fourth = 1
    get
    fifth = 1
}`,
		);
		const found = (name: string) =>
			view.definitions(file, `<p>{${name}}</p>`, 4).length;
		for (const name of [
			"get",
			"set",
			"async",
			"static",
			"readonly",
			"accessor",
			"declare",
			"heading",
			"fifth",
		])
			expect(found(name), name).toBe(1);
		for (const name of ["first", "second", "third", "fourth"])
			expect(found(name), name).toBe(0);
	});

	it("lists the same uses of a public member from its script and template", async () => {
		const view = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
		view.setModel(workspace.model);
		const code = "export default class List { @api title; }";
		const text = "<p title={title}>{title}</p>";
		view.update(script, code);
		view.update(file, text);
		const from = async (path: string, source: string, offset: number) =>
			(await view.references(path, source, offset, read)).references;
		const fromScript = await from(script, code, code.indexOf("title"));
		expect(fromScript).toHaveLength(2);
		expect(await from(file, text, text.indexOf("{title") + 1)).toEqual(
			fromScript,
		);
	});

	it("lists a public member's uses in its own template", async () => {
		const view = new HostWorkspace(undefined, { lwcTemplateNavigation: true });
		view.setModel(workspace.model);
		view.update(script, "export default class List { @api title; }");
		const text = "<p title={title}>{title}</p>";
		const report = await view.references(
			file,
			text,
			text.indexOf("{title") + 1,
			read,
		);
		expect(report.references.map((r) => r.offset)).toEqual([
			text.indexOf("{title") + 1,
			text.lastIndexOf("{title") + 1,
		]);
	});
});

describe("element loops", () => {
	it("scopes a for:each on an element to that element", () => {
		const text = `<ul><li for:each={rows} for:item="row" key={row.id}><li>{row.a}</li></li><li>{row.b}</li></ul>`;
		const declared = text.indexOf('"row"') + 1;
		for (const marker of ["row.id", "row.a"])
			expect(definition(text, marker)[0]?.offset, marker).toBe(declared);
		expect(definition(text, "row.b")).toEqual([]);
		const self = `<c-x for:each={rows} for:item="row" key={row.id}/><p>{row.b}</p>`;
		expect(definition(self, "row.id")[0]?.offset).toBe(
			self.indexOf('"row"') + 1,
		);
		expect(definition(self, "row.b")).toEqual([]);
	});
});

it("leaves template names to other servers unless asked", () => {
	const released = new HostWorkspace();
	released.setModel(workspace.model);
	const text = `<template for:each={rows} for:item="row">{row.id}</template>`;
	expect(released.definitions(file, text, text.indexOf("row.id"))).toEqual([]);
});
