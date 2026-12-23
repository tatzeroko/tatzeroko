import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import {
	SObjectIndex,
	VIEW_LIMIT,
} from "../../../core/src/metadata/sobject-index";
import { createWorkspace, describeObjects } from "./host";

const project = (root: string, manifest: object) =>
	parseProject(`${root}/sfdx-project.json`, JSON.stringify(manifest));

const field = (name: string, type = "Text") =>
	`<CustomField><fullName>${name}</fullName><type>${type}</type></CustomField>`;

const describeClass = (name: string, fields: string[]) =>
	`global class ${name} {\n${fields.map((f) => `    global String ${f};`).join("\n")}\n}`;

/**
 * `/a` declares a dependency on `/b`'s package; `/c` is an unrelated project
 * of the same (empty) namespace; `/n` is namespaced.
 */
function model({ aDependsOnB = true, cNamespace = "" } = {}) {
	return new WorkspaceModel([
		project("/a", {
			packageDirectories: [
				{
					path: "app",
					package: "App",
					dependencies: aDependsOnB ? [{ package: "Base" }] : [],
				},
			],
		}),
		project("/b", { packageDirectories: [{ path: "src", package: "Base" }] }),
		project("/c", {
			namespace: cNamespace,
			packageDirectories: [{ path: "src", package: "Other" }],
		}),
		project("/n", {
			namespace: "ns",
			packageDirectories: [{ path: "src", package: "Managed" }],
		}),
	]);
}

const FROM_A = "/a/app/classes/X.cls";
const FROM_B = "/b/src/classes/X.cls";
const FROM_C = "/c/src/classes/X.cls";
const OUTSIDE = "/elsewhere/X.cls";
const TOTAL = "/b/src/objects/Order__c/fields/Total__c.field-meta.xml";
const SECRET = "/c/src/objects/Order__c/fields/Secret__c.field-meta.xml";
const THING = "/n/src/objects/Thing__c/fields/A__c.field-meta.xml";
const ACCOUNT_DESCRIBE = "/a/.sfdx/tools/sobjects/standardObjects/Account.cls";

function index() {
	const sobjects = new SObjectIndex(model(), describeObjects);
	sobjects.update(TOTAL, field("Total__c", "Currency"));
	sobjects.update(SECRET, field("Secret__c"));
	sobjects.update(THING, field("A__c"));
	return sobjects;
}

/** Lower-case field names of an object as a file sees it; undefined when unknown. */
const fieldsOf = (sobjects: SObjectIndex, object: string, from: string) => {
	const view = sobjects.object(object, from);
	return view && [...view.fields.keys()].sort();
};

describe("SObject views kept between questions", () => {
	it("keep each asking project's visibility, whatever the order of questions", () => {
		const sobjects = index();
		for (let round = 0; round < 2; round++) {
			expect(fieldsOf(sobjects, "Order__c", FROM_A)).toEqual(["total__c"]);
			expect(fieldsOf(sobjects, "Order__c", FROM_C)).toEqual(["secret__c"]);
			expect(fieldsOf(sobjects, "order__c", FROM_B)).toEqual(["total__c"]);
			expect(fieldsOf(sobjects, "ns__Thing__c", FROM_A)).toEqual(["ns__a__c"]);
			expect(sobjects.object("Thing__c", FROM_A)).toBeUndefined();
			expect(fieldsOf(sobjects, "Thing__c", "/n/src/X.cls")).toEqual(["a__c"]);
		}
	});

	it("see every unnamespaced project, and no describe file, from outside all projects", () => {
		const sobjects = index();
		sobjects.update(ACCOUNT_DESCRIBE, describeClass("Account", ["Name"]));
		for (let round = 0; round < 2; round++) {
			expect(fieldsOf(sobjects, "Order__c", OUTSIDE)).toEqual([
				"secret__c",
				"total__c",
			]);
			expect(sobjects.object("Account", OUTSIDE)).toBeUndefined();
			expect(fieldsOf(sobjects, "Account", FROM_A)).toEqual(["name"]);
		}
	});

	it("find an object or field added after it was asked for", () => {
		const sobjects = index();
		expect(sobjects.object("Missing__c", FROM_A)).toBeUndefined();
		expect(sobjects.field("Order__c", "New__c", FROM_A)).toBeUndefined();

		sobjects.update(
			"/b/src/objects/Missing__c/fields/F__c.field-meta.xml",
			field("F__c"),
		);
		sobjects.update(
			"/b/src/objects/Order__c/fields/New__c.field-meta.xml",
			field("New__c"),
		);

		expect(fieldsOf(sobjects, "Missing__c", FROM_A)).toEqual(["f__c"]);
		expect(sobjects.field("Order__c", "New__c", FROM_A)?.name).toBe("New__c");
	});

	it("lose a field or object removed or changed after it was asked for", () => {
		const sobjects = index();
		expect(sobjects.field("Order__c", "Total__c", FROM_A)?.type).toBe(
			"Currency",
		);

		sobjects.update(TOTAL, field("Total__c", "Number"));
		expect(sobjects.field("Order__c", "Total__c", FROM_A)?.type).toBe("Number");

		// A field file without `<fullName>` declares nothing.
		sobjects.update(TOTAL, "<CustomField/>");
		expect(sobjects.field("Order__c", "Total__c", FROM_A)).toBeUndefined();

		sobjects.update(TOTAL, field("Total__c"));
		expect(sobjects.object("Order__c", FROM_A)).toBeDefined();
		expect(sobjects.remove(TOTAL)).toBe(true);
		expect(sobjects.object("Order__c", FROM_A)).toBeUndefined();
	});

	it("follow describe files added, replaced and removed", () => {
		const sobjects = index();
		expect(sobjects.object("Account", FROM_A)).toBeUndefined();

		sobjects.update(ACCOUNT_DESCRIBE, describeClass("Account", ["Name"]));
		expect(fieldsOf(sobjects, "Account", FROM_A)).toEqual(["name"]);

		sobjects.update(
			ACCOUNT_DESCRIBE,
			describeClass("Account", ["Name", "Industry"]),
		);
		expect(fieldsOf(sobjects, "Account", FROM_A)).toEqual(["industry", "name"]);

		sobjects.remove(ACCOUNT_DESCRIBE);
		expect(sobjects.object("Account", FROM_A)).toBeUndefined();
	});

	describe("from describe files read together", () => {
		const CUSTOM_ACCOUNT = "/a/.sfdx/tools/sobjects/customObjects/Account.cls";
		const THING_DESCRIBE = "/a/.sfdx/tools/sobjects/customObjects/Thing__c.cls";
		const EMPTY_DESCRIBE = "/a/.sfdx/tools/sobjects/customObjects/Empty.cls";
		// Two describes of Account in one project, the later one kept; a class
		// after characters outside the basic plane, for UTF-16 offsets; a file
		// without a class.
		const first: [string, string][] = [
			[ACCOUNT_DESCRIBE, describeClass("Account", ["Name"])],
			[CUSTOM_ACCOUNT, describeClass("Account", ["Rating", "Name"])],
			[THING_DESCRIBE, `// é😀\n${describeClass("Thing__c", ["A__c"])}`],
			[EMPTY_DESCRIBE, "// nothing here"],
		];
		const second: [string, string][] = [
			[CUSTOM_ACCOUNT, describeClass("Account", ["Industry"])],
			[THING_DESCRIBE, "// gone"],
		];
		const views = (sobjects: SObjectIndex) =>
			["Account", "Thing__c", "Empty"].map((name) =>
				sobjects.object(name, FROM_A),
			);

		it("are what reading them one after another gives", () => {
			const oneByOne = index();
			const together = index();
			for (const files of [first, second]) {
				for (const [path, text] of files) {
					oneByOne.update(path, text);
				}
				together.updateDescribedFiles(files);
				expect(views(together)).toEqual(views(oneByOne));
			}
			expect(fieldsOf(together, "Account", FROM_A)).toEqual(["industry"]);
			expect(together.object("Thing__c", FROM_A)).toBeUndefined();

			oneByOne.remove(CUSTOM_ACCOUNT);
			together.remove(CUSTOM_ACCOUNT);
			expect(views(together)).toEqual(views(oneByOne));
			expect(() =>
				together.updateDescribedFiles([[TOTAL, field("Total__c")]]),
			).toThrow(/not a describe file/);
		});

		it("are what a workspace given them one by one knows", () => {
			const oneByOne = createWorkspace();
			const together = createWorkspace();
			for (const workspace of [oneByOne, together]) {
				workspace.setModel(model());
			}
			// Mixed with files of other indexes, in one batch.
			for (const files of [first, second]) {
				const batch: [string, string][] = [
					[TOTAL, field("Total__c", "Currency")],
					...files,
					["/a/app/classes/Uses.cls", "public class Uses {}"],
				];
				for (const [path, text] of batch) {
					oneByOne.update(path, text);
				}
				together.updateAll(batch);
				expect(views(together.sobjects)).toEqual(views(oneByOne.sobjects));
				expect(fieldsOf(together.sobjects, "Order__c", FROM_A)).toEqual([
					"total__c",
				]);
			}
			expect(fieldsOf(together.sobjects, "Account", FROM_A)).toEqual([
				"industry",
			]);
		});
	});

	it("follow a replaced model's dependencies", () => {
		const sobjects = index();
		expect(fieldsOf(sobjects, "Order__c", FROM_A)).toEqual(["total__c"]);

		sobjects.setModel(model({ aDependsOnB: false }));
		expect(sobjects.object("Order__c", FROM_A)).toBeUndefined();
		expect(fieldsOf(sobjects, "Order__c", FROM_C)).toEqual(["secret__c"]);

		sobjects.setModel(model());
		expect(fieldsOf(sobjects, "Order__c", FROM_A)).toEqual(["total__c"]);
	});

	it("follow a replaced model's namespaces from outside every project", () => {
		const sobjects = index();
		expect(fieldsOf(sobjects, "Order__c", OUTSIDE)).toEqual([
			"secret__c",
			"total__c",
		]);

		// Outside every project the asking project is the same (none) in both
		// models, so only replacing the model can drop the view.
		sobjects.setModel(model({ cNamespace: "zz" }));
		expect(fieldsOf(sobjects, "Order__c", OUTSIDE)).toEqual(["total__c"]);
		expect(fieldsOf(sobjects, "zz__Order__c", OUTSIDE)).toEqual([
			"zz__secret__c",
		]);
	});

	it("stay correct when more names are asked than the limit keeps", () => {
		const sobjects = index();
		const names = Array.from({ length: VIEW_LIMIT + 1 }, (_, i) => `M${i}__c`);

		// Cycling through one name more than the limit drops the views again
		// and again; every answer must still be today's.
		for (let round = 0; round < 3; round++) {
			for (const [i, name] of names.entries()) {
				expect(sobjects.object(name, FROM_A)).toBeUndefined();
				if (i % 5_000 === 0) {
					expect(fieldsOf(sobjects, "Order__c", FROM_A)).toEqual(["total__c"]);
				}
			}
		}

		sobjects.update(
			"/b/src/objects/M7__c/fields/F__c.field-meta.xml",
			field("F__c"),
		);
		expect(fieldsOf(sobjects, "M7__c", FROM_A)).toEqual(["f__c"]);
		expect(fieldsOf(sobjects, "Order__c", FROM_C)).toEqual(["secret__c"]);
	});

	it("leave a field unanswered when two package directories declare it differently", () => {
		const sameProject = new WorkspaceModel([
			project("/p", {
				packageDirectories: [
					{ path: "app", package: "App" },
					{ path: "core", package: "Core" },
				],
			}),
		]);
		const from = "/p/app/classes/X.cls";
		const lookup = "/p/core/objects/Account/fields/Parent__c.field-meta.xml";
		const checkbox = "/p/app/objects/Account/fields/Parent__c.field-meta.xml";
		const lookupField =
			"<CustomField><fullName>Parent__c</fullName><type>Lookup</type><referenceTo>Thing__c</referenceTo></CustomField>";
		const checkboxField = field("Parent__c", "Checkbox");
		const answers = (order: [string, string][]) => {
			const sobjects = new SObjectIndex(sameProject);
			for (const [path, text] of order) {
				sobjects.update(path, text);
			}
			return [
				fieldsOf(sobjects, "Account", from),
				sobjects.object("Account", from)?.fields.get("parent__c"),
			];
		};

		const [names, parent] = answers([
			[lookup, lookupField],
			[checkbox, checkboxField],
		]);
		expect(names).toEqual([]);
		expect(parent).toBeUndefined();
		expect(
			answers([
				[checkbox, checkboxField],
				[lookup, lookupField],
			]),
		).toEqual([[], undefined]);
	});
});

describe("fields that package directories in reach declare differently", () => {
	const sameProject = () =>
		new WorkspaceModel([
			project("/p", {
				packageDirectories: [
					{ path: "app", package: "App" },
					{ path: "core", package: "Core" },
				],
			}),
		]);
	const from = "/p/app/classes/X.cls";
	const inApp = "/p/app/objects/Account/fields/Parent__c.field-meta.xml";
	const inCore = "/p/core/objects/Account/fields/Parent__c.field-meta.xml";
	const describeFile = "/p/.sfdx/tools/sobjects/standardObjects/Account.cls";
	const lookup = (to: string) =>
		`<CustomField><fullName>Parent__c</fullName><type>Lookup</type><referenceTo>${to}</referenceTo></CustomField>`;

	/** An index of these files, read in this order, through this build's engine. */
	const indexOf = (files: [string, string][]) => {
		const sobjects = new SObjectIndex(sameProject(), describeObjects);
		for (const [path, text] of files) {
			sobjects.update(path, text);
		}
		return sobjects;
	};
	const parentOf = (sobjects: SObjectIndex) =>
		sobjects.object("Account", from)?.fields.get("parent__c");

	it("keep a field whose declarations differ only in letter case", () => {
		for (const files of [
			[
				[inApp, lookup("Thing__c")],
				[inCore, lookup("thing__c")],
			],
			[
				[inCore, lookup("thing__c")],
				[inApp, lookup("Thing__c")],
			],
		] as [string, string][][]) {
			const parent = parentOf(indexOf(files));
			// The first file in sorted order gives the spelling and the place.
			expect(parent?.referenceTo).toBe("Thing__c");
			expect(parent?.file).toBe(inApp);
		}
	});

	it("keep identical duplicates, from the first file in sorted order", () => {
		const parent = parentOf(
			indexOf([
				[inCore, lookup("Thing__c")],
				[inApp, lookup("Thing__c")],
			]),
		);
		expect(parent?.file).toBe(inApp);
	});

	it("do not let the describe file fill in a conflicting field", () => {
		const sobjects = indexOf([
			[describeFile, describeClass("Account", ["Parent__c", "Name"])],
			[inApp, field("Parent__c", "Checkbox")],
			[inCore, lookup("Thing__c")],
		]);
		expect(fieldsOf(sobjects, "Account", from)).toEqual(["name"]);
	});

	it("follow saves and removals as a fresh index would", () => {
		const checkbox = field("Parent__c", "Checkbox");
		const sobjects = indexOf([
			[inApp, checkbox],
			[inCore, lookup("Thing__c")],
		]);
		expect(parentOf(sobjects)).toBeUndefined();

		sobjects.update(inApp, checkbox);
		expect(parentOf(sobjects)).toBeUndefined();

		sobjects.remove(inApp);
		expect(parentOf(sobjects)).toEqual(
			parentOf(indexOf([[inCore, lookup("Thing__c")]])),
		);
		expect(parentOf(sobjects)?.type).toBe("Lookup");

		sobjects.update(inApp, checkbox);
		expect(parentOf(sobjects)).toBeUndefined();

		sobjects.update(inApp, lookup("THING__C"));
		expect(parentOf(sobjects)).toEqual(
			parentOf(
				indexOf([
					[inCore, lookup("Thing__c")],
					[inApp, lookup("THING__C")],
				]),
			),
		);
		expect(parentOf(sobjects)?.referenceTo).toBe("THING__C");
	});
});

describe("child relationships of a lookup that package directories declare", () => {
	const sameProject = () =>
		new WorkspaceModel([
			project("/p", {
				packageDirectories: [
					{ path: "app", package: "App" },
					{ path: "core", package: "Core" },
				],
			}),
		]);
	const from = "/p/app/classes/X.cls";
	const inApp = "/p/app/objects/Account/fields/Parent__c.field-meta.xml";
	const inCore = "/p/core/objects/Account/fields/Parent__c.field-meta.xml";
	const parentDescribe = "/p/.sfdx/tools/sobjects/customObjects/Thing__c.cls";
	const lookup = (to = "Thing__c", relationship = "Children") =>
		`<CustomField><fullName>Parent__c</fullName><type>Lookup</type><referenceTo>${to}</referenceTo><relationshipName>${relationship}</relationshipName></CustomField>`;
	const checkbox = field("Parent__c", "Checkbox");

	const indexOf = (files: [string, string][]) => {
		const sobjects = new SObjectIndex(sameProject(), describeObjects);
		for (const [path, text] of files) {
			sobjects.update(path, text);
		}
		return sobjects;
	};
	/** What a file sees of the relationship and of the field behind it. */
	const answers = (sobjects: SObjectIndex, relationship = "Children__r") => {
		const child = sobjects.childRelationship("Thing__c", relationship, from);
		return {
			child: child && { object: child.object, file: child.field.file },
			names: sobjects.childRelationshipNames("Thing__c", from),
			field: sobjects.object("Account", from)?.fields.get("parent__c")?.file,
		};
	};
	const bothOrders = (a: [string, string], b: [string, string]) => [
		answers(indexOf([a, b])),
		answers(indexOf([b, a])),
	];

	it("give none through a field declared differently", () => {
		const none = { child: undefined, names: [], field: undefined };
		expect(bothOrders([inApp, checkbox], [inCore, lookup()])).toEqual([
			none,
			none,
		]);
		// Two lookups that name different relationships: neither is meant.
		expect(
			bothOrders([inApp, lookup("Thing__c", "Kids")], [inCore, lookup()]),
		).toEqual([none, none]);
	});

	it("give one through identical duplicates, from the file the field comes from", () => {
		const one = {
			child: { object: "Account", file: inApp },
			names: ["Children__r"],
			field: inApp,
		};
		expect(bothOrders([inApp, lookup()], [inCore, lookup()])).toEqual([
			one,
			one,
		]);
	});

	it("give one through declarations that differ only in letter case", () => {
		const sobjects = indexOf([
			[inCore, lookup("thing__c", "children")],
			[inApp, lookup("Thing__c", "Children")],
		]);
		expect(answers(sobjects)).toEqual({
			child: { object: "Account", file: inApp },
			names: ["Children__r"],
			field: inApp,
		});
		expect(answers(sobjects, "CHILDREN__R").child?.file).toBe(inApp);
	});

	it("are not filled in by a describe or an org snapshot", () => {
		const sobjects = indexOf([
			[
				parentDescribe,
				"global class Thing__c {\n    global List<Account> Children__r;\n}",
			],
			[inApp, checkbox],
			[inCore, lookup()],
		]);
		sobjects.setSnapshot("/p", {
			origin: {
				orgId: "00DSIM000000001",
				userId: "005SIM000000001",
				capturedAt: "2026-12-22T00:00:00Z",
				isComplete: true,
				missingObjects: [],
				file: "/snapshot.json",
				generation: 1,
			},
			objects: [
				{
					name: "Account",
					fields: [
						{
							name: "Parent__c",
							type: "reference",
							referenceTo: ["Thing__c"],
							relationshipName: "Children__r",
							offset: 0,
							position: { line: 0, column: 0 },
						},
					],
				},
				{
					name: "Thing__c",
					fields: [],
					childRelationships: [
						{ name: "Children__r", childObject: "Account", field: "Parent__c" },
					],
				},
			],
		});
		expect(answers(sobjects)).toEqual({
			child: undefined,
			names: [],
			field: undefined,
		});
	});

	it("follow saves and removals as a fresh index would", () => {
		const sobjects = indexOf([
			[inApp, checkbox],
			[inCore, lookup()],
		]);
		const fresh = (files: [string, string][]) => answers(indexOf(files));
		expect(answers(sobjects)).toEqual(
			fresh([
				[inApp, checkbox],
				[inCore, lookup()],
			]),
		);

		sobjects.update(inApp, lookup());
		expect(answers(sobjects)).toEqual(
			fresh([
				[inApp, lookup()],
				[inCore, lookup()],
			]),
		);
		expect(answers(sobjects).child?.file).toBe(inApp);

		sobjects.remove(inApp);
		expect(answers(sobjects)).toEqual(fresh([[inCore, lookup()]]));
		expect(answers(sobjects).child?.file).toBe(inCore);

		sobjects.update(inApp, checkbox);
		expect(answers(sobjects).child).toBeUndefined();
		sobjects.remove(inCore);
		expect(answers(sobjects)).toEqual(fresh([[inApp, checkbox]]));
	});
});

describe("child relationships", () => {
	const LOOKUP = "/b/src/objects/Line__c/fields/Order__c.field-meta.xml";
	const lookup =
		"<CustomField><fullName>Order__c</fullName><type>Lookup</type><referenceTo>Order__c</referenceTo><relationshipName>Lines</relationshipName></CustomField>";

	const childOf = (aDependsOnB: boolean, from: string) => {
		const sobjects = new SObjectIndex(model({ aDependsOnB }));
		sobjects.update(LOOKUP, lookup);
		return sobjects.childRelationship("Order__c", "Lines__r", from)?.object;
	};

	it("come from the own project and from declared dependencies of its namespace", () => {
		expect(childOf(true, FROM_B)).toBe("Line__c");
		expect(childOf(true, FROM_A)).toBe("Line__c");
	});

	it("do not come from undeclared or unrelated projects", () => {
		expect(childOf(false, FROM_A)).toBeUndefined();
		expect(childOf(true, FROM_C)).toBeUndefined();
		expect(childOf(true, OUTSIDE)).toBeUndefined();
	});

	it("do not come unprefixed from a dependency of another namespace", () => {
		const sobjects = new SObjectIndex(
			new WorkspaceModel([
				project("/a", {
					packageDirectories: [
						{
							path: "app",
							package: "App",
							dependencies: [{ package: "Managed" }],
						},
					],
				}),
				project("/n", {
					namespace: "ns",
					packageDirectories: [{ path: "src", package: "Managed" }],
				}),
			]),
		);
		sobjects.update(
			"/n/src/objects/Line__c/fields/Order__c.field-meta.xml",
			lookup,
		);
		expect(
			sobjects.childRelationship("Order__c", "Lines__r", FROM_A),
		).toBeUndefined();
	});

	it("come prefixed from a declared dependency of another namespace", () => {
		const sobjects = new SObjectIndex(
			new WorkspaceModel([
				project("/a", {
					packageDirectories: [
						{
							path: "app",
							package: "App",
							dependencies: [{ package: "Managed" }],
						},
					],
				}),
				project("/n", {
					namespace: "ns",
					packageDirectories: [{ path: "src", package: "Managed" }],
				}),
			]),
		);
		sobjects.update(
			"/n/src/objects/Line__c/fields/Order__c.field-meta.xml",
			lookup,
		);
		expect(
			sobjects.childRelationship("ns__Order__c", "ns__Lines__r", FROM_A)
				?.object,
		).toBe("ns__Line__c");
		expect(sobjects.childRelationshipNames("ns__Order__c", FROM_A)).toEqual([
			"ns__Lines__r",
		]);
	});

	it("stay unprefixed inside the namespace that declares them", () => {
		const sobjects = new SObjectIndex(model());
		sobjects.update(
			"/n/src/objects/Line__c/fields/Order__c.field-meta.xml",
			lookup,
		);
		expect(
			sobjects.childRelationship("Order__c", "Lines__r", "/n/src/classes/X.cls")
				?.object,
		).toBe("Line__c");
		expect(
			sobjects.childRelationship("ns__Order__c", "ns__Lines__r", FROM_C),
		).toBeUndefined();
	});
});
