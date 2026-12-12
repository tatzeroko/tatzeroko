import { describe, expect, it } from "vitest";
import { encodeApexFacts } from "../src/apex/encoded-facts";
import type { SymbolPool } from "../src/apex/symbol-pool";
import { ApexIndex } from "../src/index/apex-index";
import { parseProject, WorkspaceModel } from "../src/workspace/model";

const FILE = "/w/app/classes/Widget.cls";
const OTHER = "/w/app/classes/Gadget.cls";

const WIDGET = `public class Widget {
	public static Integer size(Widget other) {
		return 1;
	}
}`;
const GADGET = `public class Gadget {
	public Integer width() {
		return Widget.size(this);
	}
}`;
const RENAMED = `public class Renamed {
	public Integer height() {
		return 1;
	}
}`;

const model = () =>
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
	]);

/** The pool the index interns into; its lifetime is what these tests measure. */
const poolOf = (index: ApexIndex) =>
	(index as unknown as { readonly pool: SymbolPool }).pool;

describe("SymbolPool lifetime", () => {
	it("releases a removed file's strings and ids", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);
		expect(poolOf(index).stringCount).toBeGreaterThan(0);
		expect(poolOf(index).lookup("Widget")).toBeDefined();

		index.remove(FILE);

		expect(index.filesMentioning("Widget")).toEqual([]);
		expect(poolOf(index).lookup("Widget")).toBeUndefined();
		expect(poolOf(index).stringCount).toBe(0);
		expect(poolOf(index).size).toBe(0);
		expect(poolOf(index).listCount).toBe(0);
	});

	it("keeps a surviving file's strings, including ones a removed file shared", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);
		index.update(OTHER, GADGET);
		const types = index.typesIn(FILE);

		index.remove(OTHER);

		expect(index.filesMentioning("Widget")).toEqual([FILE]);
		expect(index.typesIn(FILE)).toEqual(types);
		expect(poolOf(index).lookup("Widget")).toBeDefined();
		expect(poolOf(index).lookup("Gadget")).toBeUndefined();
	});

	it("re-interns a re-created file cleanly", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);
		index.remove(FILE);
		expect(poolOf(index).lookup("Widget")).toBeUndefined();

		index.update(FILE, WIDGET);

		expect(poolOf(index).lookup("Widget")).toBeDefined();
		expect(index.filesMentioning("Widget")).toEqual([FILE]);
		expect(index.resolveType("Widget", FILE)).toHaveLength(1);
	});

	it("releases identifiers that a replaced file no longer mentions", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);

		index.update(FILE, RENAMED);

		expect(index.filesMentioning("Widget")).toEqual([]);
		expect(poolOf(index).lookup("Widget")).toBeUndefined();
		expect(index.resolveType("Renamed", FILE)).toHaveLength(1);
	});

	it("keeps an identifier another file still mentions when a file is replaced", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);
		index.update(OTHER, GADGET);
		const widgetId = poolOf(index).lookup("Widget");

		index.update(FILE, RENAMED);

		expect(index.filesMentioning("Widget")).toEqual([OTHER]);
		expect(poolOf(index).lookup("Widget")).toBe(widgetId);
		expect(index.resolveType("Gadget", OTHER)).toHaveLength(1);
	});

	it("keeps the pool and its ids when the model is replaced", () => {
		const index = new ApexIndex(model());
		index.update(FILE, WIDGET);
		const widgetId = poolOf(index).lookup("Widget");

		index.setModel(model());

		expect(poolOf(index).lookup("Widget")).toBe(widgetId);
		expect(index.filesMentioning("Widget")).toEqual([FILE]);
		expect(index.typesIn(FILE)).toHaveLength(1);
	});

	it("drops strings an incomplete file interned but never kept", () => {
		const index = new ApexIndex(model());
		index.update(FILE, "@AuraEnabled(cacheable=true)");
		expect(poolOf(index).stringCount).toBeGreaterThan(0);

		index.remove(FILE);

		expect(poolOf(index).stringCount).toBe(0);
		expect(poolOf(index).size).toBe(0);
	});

	it("releases the ids of a decoded batch once its files are removed", () => {
		const index = new ApexIndex(model());
		index.updateAll(
			[
				[FILE, WIDGET],
				[OTHER, GADGET],
			],
			encodeApexFacts,
		);

		expect(index.filesMentioning("Widget")).toEqual([FILE, OTHER]);
		index.remove(FILE);
		expect(poolOf(index).stringCount).toBeGreaterThan(0);

		index.remove(OTHER);

		expect(poolOf(index).stringCount).toBe(0);
		expect(poolOf(index).size).toBe(0);
		expect(poolOf(index).listCount).toBe(0);
	});
});
