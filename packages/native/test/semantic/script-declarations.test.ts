import { describe, expect, it } from "vitest";
import {
	generateTypings,
	parseProject,
	type TypingsCache,
	WorkspaceModel,
} from "../../../core/src";
import { createWorkspace } from "./host";

const CLASS = `public class Ctl {
	/** Finds contacts. */
	@AuraEnabled(cacheable=true)
	public static List<Contact> search(String query) { return null; }
}`;

const LABELS =
	"<CustomLabels><labels><fullName>Hi</fullName><value>Hello\r\nworld</value></labels></CustomLabels>";

/** A workspace of one project: one Apex class, one label and one component. */
function fixture(apex = CLASS) {
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	ws.update("/w/app/classes/Ctl.cls", apex);
	ws.update("/w/app/labels/CustomLabels.labels-meta.xml", LABELS);
	ws.update(
		"/w/app/lwc/btn/btn.js",
		'import search from "@salesforce/apex/Ctl.search";\nimport hi from "@salesforce/label/c.Hi";\n',
	);
	const generate = (cache?: TypingsCache) =>
		generateTypings(
			{
				model: ws.model,
				apex: ws.apex,
				sobjects: ws.sobjects,
				lwc: ws.lwc,
				named: ws.named,
			},
			ws.model.projects[0],
			cache,
		);
	return { ws, generate };
}

const typings = (apex = CLASS) => fixture(apex).generate();

describe("script declarations", () => {
	it("writes again with a cache what it writes without one", () => {
		const { ws, generate } = fixture();
		const cache: TypingsCache = new Map();
		generate(cache);

		for (const apex of [
			CLASS,
			// Each moves one input of the method's file.
			CLASS.replace("Finds contacts", "Finds some contacts"),
			CLASS.replace("	/** Finds", "\n	/** Finds"),
			CLASS.replace("String query", "Integer query"),
			CLASS.replace("List<Contact> search", "List<Account> search"),
			CLASS.replace("search(", "lookUp("),
		]) {
			ws.update("/w/app/classes/Ctl.cls", apex);
			expect(generate(cache), apex).toEqual(generate());
		}
	});

	it("records each generated module's declaration as the emitter writes it", () => {
		const { declarations, modules } = typings();

		expect(declarations["@salesforce/apex/Ctl.search"]).toEqual({
			kind: "method",
			signature:
				"search(params: { query?: string | null }): Promise<_.SObjectRecord[]>",
		});
		// A label's text is kept as it is, line breaks included.
		expect(declarations["@salesforce/label/c.Hi"]).toEqual({
			kind: "value",
			type: "string",
			documentation: "Hello\r\nworld",
		});
		expect(modules["c/btn"]).toMatch(/lwc\/btn\/btn\.js$/);
		expect(declarations["c/btn"]).toBeUndefined();
	});

	it("declares no parameters for a method whose parameter list is unfinished", () => {
		const { declarations } = typings(
			CLASS.replace("String query)", "String query,"),
		);

		expect(declarations["@salesforce/apex/Ctl.search"]).toEqual({
			kind: "method",
			signature:
				"search(params?: { readonly [name: string]: unknown }): Promise<_.SObjectRecord[]>",
		});
	});
});
