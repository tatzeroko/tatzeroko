import type { ApexSchema } from "@tatzeroko/core";
import { describe, expect, it } from "vitest";
import {
	ARTIFACTS,
	type BackendKind,
	loadBackend,
	type SemanticWorkspace,
} from "../src";

/**
 * The binding of a semantic workspace, on both builds: every question
 * crosses, objects are asked of the host, errors reach the caller and
 * disposal is explicit. What the answers should be is tested in the crate
 * and, through core, in `semantic/`.
 */
const artifacts = process.env.TATZEROKO_ARTIFACTS ?? ARTIFACTS;

const FILE = "/w/app/classes/Desk.cls";
/** An astral character before the names: offsets are UTF-16 code units. */
const TEXT = `public class Desk { // 😀
	/** Finds one. */
	@AuraEnabled public static Account find(Integer id) { return null; }
	void run() { find(1).Name.trim(); String s = Label.Greeting; }
	void query() { Object o = [SELECT Name, (SELECT Id FROM Contacts) FROM Account]; }
}`;

const field = (name: string) => ({
	name,
	metadataType: "Text",
	valueType: "Text",
	isFromOrg: false,
});

const SCHEMA: ApexSchema = {
	object: (name) =>
		/^(account|contact)$/i.test(name)
			? { name, fields: [field("Name"), field("Id")] }
			: undefined,
	childRelationship: (parent, relationship) =>
		parent === "Account" && relationship === "Contacts" ? "Contact" : undefined,
	objectNames: () => ["Account", "Contact"],
	childRelationshipNames: () => ["Contacts"],
};

describe.each<BackendKind>(["native", "wasm"])("the %s build", (kind) => {
	const backend = loadBackend(kind, artifacts);

	const withWorkspace = (
		use: (workspace: SemanticWorkspace) => void,
		schema = SCHEMA,
	) => {
		const runtime = backend.createRuntime(1);
		const workspace = runtime.createSemanticWorkspace(schema);
		try {
			workspace.setLayout({
				projects: [
					{
						root: "/w",
						namespace: "",
						units: [
							{
								root: "/w/app",
								dependencies: [],
								transitiveDependencies: false,
								packageIds: [],
								versionIds: [],
							},
						],
					},
				],
			});
			workspace.indexFiles([[FILE, TEXT]]);
			use(workspace);
		} finally {
			runtime.dispose();
		}
	};

	it("carries crossProjectApex in the layout", () => {
		const other = "/x/src/classes/Other.cls";
		const project = (root: string) => ({
			root,
			namespace: "",
			units: [
				{
					root: `${root}/src`,
					dependencies: [],
					transitiveDependencies: false,
					packageIds: [],
					versionIds: [],
				},
			],
		});
		withWorkspace((workspace) => {
			workspace.indexFiles([[other, "public class Other {}"]]);
			const layout = { projects: [project("/w"), project("/x")] };
			workspace.setLayout(layout);
			expect(workspace.typesNamed("Other", FILE)).toEqual([]);
			workspace.setLayout({ ...layout, crossProjectApex: true });
			expect(workspace.typesNamed("Other", FILE)).toMatchObject([
				{ name: "Other", file: other },
			]);
		});
	});

	it("carries every question and its answer", () => {
		withWorkspace((workspace) => {
			const offset = TEXT.indexOf("find(Integer");
			const found = { file: FILE, offset, name: "find", owner: "Desk" };
			const call = TEXT.indexOf("find(1");

			expect(workspace.namesAt(FILE, TEXT, call)).toMatchObject({
				names: [{ kind: "declared", ...found }],
				isSoql: false,
			});
			expect(
				workspace.namesAt(FILE, TEXT, TEXT.indexOf("Contacts)")),
			).toMatchObject({
				names: [
					{ kind: "relationship", parent: "Account", relationship: "Contacts" },
				],
				isSoql: true,
			});
			expect(
				workspace
					.occurrences(FILE, TEXT, "find", false)
					?.map((it) => it.offset),
			).toEqual([offset, call]);
			expect(workspace.labelUses(FILE, TEXT)).toEqual({
				uses: [
					{
						name: "Greeting",
						offset: TEXT.indexOf("Greeting"),
						isCertain: true,
					},
				],
				dynamic: [],
			});
			expect(workspace.filesMentioning("trim")).toEqual([FILE]);
			expect(workspace.relations([{ file: FILE, offset }])).toEqual({
				related: [],
				platformTypes: [],
				isComplete: true,
			});
			expect(workspace.typesNamed("Desk", FILE)).toMatchObject([
				{ name: "Desk" },
			]);
			expect(workspace.methodsNamed("Desk", "find", FILE)).toMatchObject([
				found,
			]);
			expect(workspace.importableMethods("/w")).toMatchObject([
				{
					module: "@salesforce/apex/Desk.find",
					declared: found,
					method: { exposed: { line: 2, docText: "/** Finds one. */" } },
				},
			]);
			expect(workspace.resolveDeclarationTypes("Desk", FILE)).toMatchObject([
				{ file: FILE, name: "Desk", kind: "class", visibility: "own" },
			]);
			expect(
				workspace.signatureHelpAt(FILE, TEXT, call + "find(".length),
			).toMatchObject({
				signatures: [{ label: "Account find(Integer id)", declared: found }],
				activeParameter: 0,
			});
			const word = TEXT.indexOf("Name,") + 2;
			expect(workspace.completionAt(FILE, TEXT, word)).toMatchObject({
				context: "soql-field",
				replaceOffset: word - 2,
				replaceLength: 2,
			});
			expect(workspace.completionAt(FILE, TEXT, 3)).toBeUndefined();
			expect(workspace.signatureHelpAt(FILE, TEXT, 3)).toBeUndefined();
			expect(workspace.memory().declarationBytes).toBeGreaterThan(0);
		});
	});

	it("keeps a lone surrogate in a question path from stopping the engine", () => {
		withWorkspace((workspace) => {
			for (const segment of ["Caller\uD800", "Caller\uDC00", "Caller\\uD800"]) {
				const file = `/w/app/classes/${segment}.cls`;
				expect(workspace.typesNamed("Desk", file)).toMatchObject([
					{ file: FILE, name: "Desk" },
				]);
			}

			expect(workspace.typesNamed("Desk", FILE)).toMatchObject([
				{ file: FILE, name: "Desk" },
			]);
		});
	});

	it("says what an update changed, and forgets a removed file", () => {
		withWorkspace((workspace) => {
			const changedTypes = [{ file: FILE, qualifiedName: ["desk"] }];
			expect(workspace.updateFile(FILE, TEXT).kind).toBe("unchanged");
			expect(workspace.updateFile(FILE, `\n${TEXT}`).kind).toBe(
				"positionsOnly",
			);
			expect(
				workspace.updateFile(FILE, TEXT.replace("Integer id", "String id")),
			).toEqual({ kind: "semanticChange", changedTypes });
			expect(workspace.removeFile(FILE)).toEqual({
				kind: "removed",
				changedTypes,
			});
			expect(workspace.typesNamed("Desk", FILE)).toEqual([]);
		});
	});

	it("passes on what the host throws, and answers the next question", () => {
		let isBroken = true;
		withWorkspace(
			(workspace) => {
				const offset = TEXT.indexOf("Name,");
				const ask = () => workspace.namesAt(FILE, TEXT, offset).names;
				expect(ask).toThrow(/no schema today/);
				isBroken = false;
				expect(ask()).toMatchObject([{ kind: "field", field: "Name" }]);
			},
			{
				...SCHEMA,
				object: (name, file) => {
					if (isBroken) {
						throw new Error("no schema today");
					}
					return SCHEMA.object(name, file);
				},
			},
		);
	});

	it("refuses a call from inside a schema callback, and answers afterwards", () => {
		// napi-rs and wasm-bindgen each refuse a call that would change what
		// another call is reading.
		const refused =
			kind === "native" ? /cannot be borrowed mutably/ : /recursive use/;
		const documents = backend.createDocuments();
		let reenter: (() => void) | undefined;
		try {
			withWorkspace(
				(workspace) => {
					const offset = TEXT.indexOf("Name,");
					const ask = () => workspace.namesAt(FILE, TEXT, offset).names;
					const answered = ask();

					reenter = () => workspace.updateFile(FILE, "class Other {}");
					expect(ask).toThrow(refused);
					documents.open(FILE, 1, TEXT);
					workspace.updateFileFromDocument(FILE, documents, {
						file: FILE,
						text: TEXT,
					});
					reenter = () => documents.close(FILE);
					expect(ask).toThrow(refused);

					reenter = undefined;
					expect(ask()).toEqual(answered);
					expect(workspace.typesNamed("Desk", FILE)).toHaveLength(1);
					expect(documents.text(FILE)).toBe(TEXT);
				},
				{
					...SCHEMA,
					object: (name, file) => {
						reenter?.();
						return SCHEMA.object(name, file);
					},
				},
			);
		} finally {
			documents.dispose();
		}
	});

	it("frees a document store when disposed, and refuses it after", () => {
		const documents = backend.createDocuments();
		documents.open(FILE, 1, TEXT);
		documents.dispose();
		expect(() => documents.text(FILE)).toThrow(
			kind === "native" ? /disposed/ : /null pointer/,
		);
		documents.dispose();
	});

	it("keeps the workspaces of one runtime apart", () => {
		const runtime = backend.createRuntime(1);
		try {
			const [one, two] = [1, 2].map(() =>
				runtime.createSemanticWorkspace(SCHEMA),
			);
			one.updateFile(FILE, TEXT);
			expect(two.typesNamed("Desk", FILE)).toEqual([]);
			one.dispose();
			two.updateFile(FILE, TEXT);
			expect(two.typesNamed("Desk", FILE)).toHaveLength(1);
		} finally {
			runtime.dispose();
		}
	});

	it("refuses documents of another build, and one that is not open", () => {
		const own = backend.createDocuments();
		const foreign = loadBackend(kind, artifacts).createDocuments();
		try {
			withWorkspace((workspace) => {
				expect(() => workspace.updateFileFromDocument(FILE, own)).toThrow(
					/not open/,
				);
				foreign.open(FILE, 1, TEXT);
				expect(() => workspace.updateFileFromDocument(FILE, foreign)).toThrow(
					/another build/,
				);
			});
		} finally {
			own.dispose();
			foreign.dispose();
		}
	});

	it("answers questions about an open document from the document, while it is that version", () => {
		const documents = backend.createDocuments(true);
		try {
			withWorkspace((workspace) => {
				const word = TEXT.indexOf("Name,") + 2;
				const ask = (text: string) => [
					workspace.namesAt(FILE, text, TEXT.indexOf("find(1)")),
					workspace.completionAt(FILE, text, word),
					workspace.signatureHelpAt(FILE, text, TEXT.indexOf("(1)") + 1),
					workspace.occurrences(FILE, text, "find", false),
					workspace.labelUses(FILE, text),
				];
				const asked = ask(TEXT);
				documents.open(FILE, 1, TEXT);
				workspace.updateFileFromDocument(FILE, documents, {
					file: FILE,
					text: TEXT,
				});
				const opened = documents.heapBytes;

				// The tokens are read once, and kept with the document.
				expect(ask(TEXT)).toEqual(asked);
				const withTokens = documents.heapBytes;
				expect(withTokens).toBeGreaterThan(opened);
				expect(ask(TEXT)).toEqual(asked);
				expect(documents.heapBytes).toBe(withTokens);

				// A version the engine has not read is not answered from: the
				// change dropped the tokens, and the question reads none.
				documents.change(FILE, 2, [{ range: [0, 0], text: "\n" }]);
				const edited = documents.heapBytes;
				expect(edited).toBeLessThan(withTokens);
				expect(ask(TEXT)).toEqual(asked);
				expect(documents.heapBytes).toBe(edited);

				// Nor is a file updated from its text since.
				workspace.updateFileFromDocument(FILE, documents, {
					file: FILE,
					text: `\n${TEXT}`,
				});
				workspace.updateFile(FILE, TEXT);
				expect(ask(TEXT)).toEqual(asked);
				expect(documents.heapBytes).toBe(edited);
			});
		} finally {
			documents.dispose();
		}
	});

	it("answers uses only for the text last indexed", () => {
		const documents = backend.createDocuments(true);
		try {
			withWorkspace((workspace) => {
				const moved = `\n${TEXT}`;
				const uses = (text: string) =>
					workspace
						.occurrences(FILE, text, "find", false)
						?.map((it) => it.offset);
				const offsets = uses(TEXT);
				expect(offsets?.length).toBeGreaterThan(0);

				// Text the engine has not indexed, as read from a changed file.
				expect(uses(moved)).toBeUndefined();
				expect(workspace.labelUses(FILE, moved)).toBeUndefined();

				workspace.updateFile(FILE, moved);
				expect(uses(moved)).toEqual(offsets?.map((offset) => offset + 1));
				expect(uses(TEXT)).toBeUndefined();
				expect(workspace.labelUses(FILE, moved)).toBeDefined();

				// From an open document, the same.
				documents.open(FILE, 1, TEXT);
				workspace.updateFileFromDocument(FILE, documents, {
					file: FILE,
					text: TEXT,
				});
				expect(uses(TEXT)).toEqual(offsets);
				expect(uses(moved)).toBeUndefined();

				workspace.removeFile(FILE);
				expect(uses(TEXT)).toBeUndefined();
			});
		} finally {
			documents.dispose();
		}
	});

	it("answers from the document only while it holds the text the caller means", () => {
		const documents = backend.createDocuments(true);
		withWorkspace((workspace) => {
			const ask = (text: string) => [
				workspace.namesAt(FILE, text, TEXT.indexOf("find(1)")),
				workspace.occurrences(FILE, text, "find", false),
			];
			const asked = ask(TEXT);
			// The same length, and other answers.
			const other = TEXT.replaceAll("find", "fxnd");
			expect(ask(other)).not.toEqual(asked);

			// Closed and opened again at the same version with other text.
			documents.open(FILE, 1, TEXT);
			workspace.updateFileFromDocument(FILE, documents, {
				file: FILE,
				text: TEXT,
			});
			expect(ask(TEXT)).toEqual(asked);
			documents.close(FILE);
			documents.open(FILE, 1, other);
			expect(ask(TEXT)).toEqual(asked);

			// A store whose text is not the caller's: the engine reads the
			// store's declarations, and the caller's text answers.
			workspace.updateFileFromDocument(FILE, documents, {
				file: FILE,
				text: TEXT,
			});
			const drifted = ask(TEXT);
			expect(drifted).not.toEqual(ask(other));
			workspace.updateFile(FILE, other);
			expect(ask(TEXT)).toEqual(drifted);
			workspace.updateFile(FILE, TEXT);

			// A disposed store.
			documents.close(FILE);
			documents.open(FILE, 1, TEXT);
			workspace.updateFileFromDocument(FILE, documents, {
				file: FILE,
				text: TEXT,
			});
			documents.dispose();
			expect(ask(TEXT)).toEqual(asked);
		});
	});

	it("disposes once, with its runtime or before it, and refuses work after", () => {
		const runtime = backend.createRuntime(1);
		expect(runtime.threads).toBe(1);
		const [first, second] = [1, 2].map(() =>
			runtime.createSemanticWorkspace(SCHEMA),
		);
		first.dispose();
		first.dispose();
		expect(() => first.updateFile(FILE, TEXT)).toThrow(/disposed/);
		second.updateFile(FILE, TEXT);
		runtime.dispose();
		runtime.dispose();
		expect(() => second.updateFile(FILE, TEXT)).toThrow(/disposed/);
		expect(() => second.typesNamed("Desk", FILE)).toThrow(/disposed/);
		expect(() => runtime.createSemanticWorkspace(SCHEMA)).toThrow(/disposed/);
		second.dispose();
	});
});
