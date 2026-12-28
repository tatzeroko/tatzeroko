import { describe, expect, it } from "vitest";
import { HostWorkspace, parseProject, WorkspaceModel } from "../src";

const workspace = new HostWorkspace();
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
