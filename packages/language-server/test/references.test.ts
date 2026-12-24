import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CancellationToken,
	type Connection,
	type Location,
	LSPErrorCodes,
	type ReferenceParams,
	ResponseError,
	type TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { createConnectedSchemas } from "../src/connected";
import type { ServerOptions } from "../src/context";
import { decorateLanguageHandlers } from "../src/handlers";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";
import { IGNORED_LANGUAGES } from "./ignored-languages";

type ReferencesHandler = (
	params: ReferenceParams,
	token: CancellationToken,
) => Promise<Location[] | ResponseError | null>;

const manifest = (
	name: string,
	dependencies: string[] = [],
	namespace?: string,
	transitive = false,
) =>
	JSON.stringify({
		...(namespace ? { namespace } : {}),
		packageDirectories: [
			{
				path: "src",
				package: name,
				versionNumber: "1.0.0.NEXT",
				dependencies: dependencies.map((dependency) => ({
					package: dependency,
				})),
				...(transitive ? { calculateTransitiveDependencies: true } : {}),
			},
		],
	});

const CALLER = (name: string, call = "Util.go") =>
	`public class ${name} {\n\tvoid run() {\n\t\t${call}();\n\t}\n}\n`;

// `user` and `user2` declare a dependency on `base`'s package; `other` uses
// the same class without declaring it.
const FILES: Record<string, string> = {
	"base/sfdx-project.json": manifest("base"),
	"base/src/classes/Util.cls":
		"public class Util {\n\tpublic static void go() {}\n}\n",
	"base/src/classes/Inner.cls": CALLER("Inner"),
	"user/sfdx-project.json": manifest("user", ["base"]),
	"user/src/classes/Use.cls": CALLER("Use"),
	"user2/sfdx-project.json": manifest("user2", ["base"]),
	"user2/src/classes/UseToo.cls": CALLER("UseToo"),
	"other/sfdx-project.json": manifest("other"),
	"other/src/classes/Guess.cls": CALLER("Guess"),
	// The same between namespaced packages.
	"nsbase/sfdx-project.json": manifest("nsbase", [], "nsb"),
	"nsbase/src/classes/NsUtil.cls":
		"global class NsUtil {\n\tglobal static void go() {}\n}\n",
	"nsuser/sfdx-project.json": manifest("nsuser", ["nsbase"], "nsu"),
	"nsuser/src/classes/NsUse.cls": CALLER("NsUse", "nsb.NsUtil.go"),
	"nsother/sfdx-project.json": manifest("nsother", [], "nso"),
	"nsother/src/classes/NsGuess.cls": CALLER("NsGuess", "nsb.NsUtil.go"),
	// Two packages of one project: the project is the boundary, as for
	// definitions, so a use in an undeclaring package of it still counts.
	"mono/sfdx-project.json": JSON.stringify({
		packageDirectories: [
			{ path: "lib", package: "lib", versionNumber: "1.0.0.NEXT" },
			{ path: "app", package: "app", versionNumber: "1.0.0.NEXT" },
		],
	}),
	"mono/lib/classes/Lib.cls":
		"public class Lib {\n\tpublic static void go() {}\n}\n",
	"mono/app/classes/App.cls": CALLER("App", "Lib.go"),
	// `ttop` lists only `tmid` and lets Salesforce work out `tbase`; `tlist`
	// lists only `tmid` without that setting.
	"tbase/sfdx-project.json": manifest("tbase"),
	"tbase/src/classes/TUtil.cls":
		"public virtual class TUtil {\n\tpublic virtual void go() {}\n}\n",
	"tmid/sfdx-project.json": manifest("tmid", ["tbase"]),
	"tmid/src/classes/TSub.cls":
		"public class TSub extends TUtil {\n\tpublic override void go() {}\n}\n",
	"ttop/sfdx-project.json": manifest("ttop", ["tmid"], undefined, true),
	"ttop/src/classes/TTop.cls":
		"public class TTop {\n\tvoid run(TUtil u, TSub s) {\n\t\tu.go();\n\t\ts.go();\n\t}\n}\n",
	"tlist/sfdx-project.json": manifest("tlist", ["tmid"]),
	"tlist/src/classes/TList.cls":
		"public class TList {\n\tvoid run(TUtil u) {\n\t\tu.go();\n\t}\n}\n",
	// A namespaced field is metadata, which navigation follows across projects.
	"fields/sfdx-project.json": manifest("fields", [], "acme"),
	"fields/src/objects/Widget__c/Widget__c.object-meta.xml":
		'<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata"></CustomObject>\n',
	"fields/src/objects/Widget__c/fields/Foo__c.field-meta.xml":
		'<?xml version="1.0" encoding="UTF-8"?>\n<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">\n<fullName>Foo__c</fullName>\n<type>Text</type>\n<length>10</length>\n</CustomField>\n',
	"fieldUser/sfdx-project.json": manifest("fieldUser", [], "qq"),
	"fieldUser/src/classes/FieldUse.cls":
		"public class FieldUse {\n\tvoid run(acme__Widget__c w) {\n\t\tString s = w.acme__Foo__c;\n\t}\n}\n",
};

describe("references across projects", () => {
	let root: string;
	let service: WorkspaceService;
	// Started with crossProjectApex, which the engine reads only at start.
	let openService: WorkspaceService;

	beforeAll(async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-refs-"));
		root = fs.realpathSync(base);
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: () => {},
		});
		openService = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: () => {},
			crossProjectApex: true,
		});
		await Promise.all([service.initialize(), openService.initialize()]);
	});

	afterAll(async () => {
		await Promise.all([service.dispose(), openService.dispose()]);
		fs.rmSync(root, { recursive: true, force: true });
	});

	/** The references handler as the server registers it, over `service`. */
	const handlerFor = (
		options: ServerOptions,
		over: {
			service?: WorkspaceService;
			documents?: TextDocuments<TextDocument>;
		} = {},
	): ReferencesHandler => {
		let references: ReferencesHandler | undefined;
		// Only the registrations are needed; the other handlers are not called.
		const connection = new Proxy(
			{},
			{
				get: (_, name) =>
					name === "languages"
						? IGNORED_LANGUAGES
						: (handler: ReferencesHandler): void => {
								if (name === "onReferences") {
									references = handler;
								}
							},
			},
		) as unknown as Connection;
		const documents = {
			get: (uri: string) => {
				const file = fileURLToPath(uri);
				return TextDocument.create(
					uri,
					"apex",
					1,
					fs.readFileSync(file, "utf8"),
				);
			},
		} as unknown as TextDocuments<TextDocument>;
		decorateLanguageHandlers({
			connection,
			documents: over.documents ?? documents,
			state: {
				service:
					over.service ??
					(options.crossProjectApex === true ? openService : service),
				options,
				connected: createConnectedSchemas(),
				canWatchFiles: false,
				canFollowWorkspaceFolders: false,
			},
			lastEdit: () => undefined,
		});
		if (!references) {
			throw new Error("no references handler registered");
		}
		return references;
	};

	const referencesAt = async (
		file: string,
		marker: string,
		delta: number,
		options: ServerOptions = {},
	) => {
		const text = FILES[file];
		const document = TextDocument.create("file:///x", "apex", 1, text);
		const locations = await handlerFor(options)(
			{
				textDocument: { uri: pathToFileURL(path.join(root, file)).href },
				position: document.positionAt(text.indexOf(marker) + delta),
				context: { includeDeclaration: false },
			},
			CancellationToken.None,
		);
		if (locations instanceof ResponseError) {
			throw locations;
		}
		return (locations ?? [])
			.map(({ uri }) => path.relative(root, fileURLToPath(uri)))
			.sort();
	};

	const dependents = [
		"base/src/classes/Inner.cls",
		"user/src/classes/Use.cls",
		"user2/src/classes/UseToo.cls",
	];

	it("finds uses in projects that depend on a class, asked at its declaration", async () => {
		expect(
			await referencesAt("base/src/classes/Util.cls", "class Util", 7),
		).toEqual(dependents);
		expect(
			await referencesAt("base/src/classes/Util.cls", "void go", 6),
		).toEqual(dependents);
	});

	it("finds uses in other dependent projects, asked from a use", async () => {
		expect(
			await referencesAt("user/src/classes/Use.cls", "Util.go", 1),
		).toEqual(dependents);
		expect(
			await referencesAt("user/src/classes/Use.cls", "Util.go", 6),
		).toEqual(dependents);
	});

	it("gives nothing from a project that does not declare the dependency", async () => {
		expect(
			await referencesAt("other/src/classes/Guess.cls", "Util.go", 1),
		).toEqual([]);
	});

	it("keeps namespaced packages to their declared dependencies", async () => {
		expect(
			await referencesAt("nsbase/src/classes/NsUtil.cls", "class NsUtil", 7),
		).toEqual(["nsuser/src/classes/NsUse.cls"]);
		expect(
			await referencesAt("nsbase/src/classes/NsUtil.cls", "void go", 6),
		).toEqual(["nsuser/src/classes/NsUse.cls"]);
	});

	it("counts packages Salesforce works out from calculateTransitiveDependencies", async () => {
		// `s.go()` reaches `go` through `TSub`'s override.
		expect(
			await referencesAt("tbase/src/classes/TUtil.cls", "void go", 6),
		).toEqual(["ttop/src/classes/TTop.cls", "ttop/src/classes/TTop.cls"]);
		expect(await referencesAt("ttop/src/classes/TTop.cls", "u.go", 3)).toEqual([
			"ttop/src/classes/TTop.cls",
			"ttop/src/classes/TTop.cls",
		]);
	});

	it("answers within one project as before, whatever its packages declare", async () => {
		expect(
			await referencesAt("mono/lib/classes/Lib.cls", "class Lib", 7),
		).toEqual(["mono/app/classes/App.cls"]);
	});

	it("routes uses of metadata as navigation does", async () => {
		expect(
			await referencesAt(
				"fieldUser/src/classes/FieldUse.cls",
				"acme__Foo__c",
				2,
			),
		).toEqual(["fieldUser/src/classes/FieldUse.cls"]);
	});

	it("finds uses in every project only when asked to", async () => {
		expect(
			await referencesAt("base/src/classes/Util.cls", "class Util", 7, {
				crossProjectApex: true,
			}),
		).toEqual([...dependents, "other/src/classes/Guess.cls"].sort());
		expect(
			await referencesAt("nsbase/src/classes/NsUtil.cls", "class NsUtil", 7, {
				crossProjectApex: true,
			}),
		).toEqual([
			"nsother/src/classes/NsGuess.cls",
			"nsuser/src/classes/NsUse.cls",
		]);
	});

	describe("while files change during the search", () => {
		const util = "base/src/classes/Util.cls";
		const use = "user/src/classes/Use.cls";

		/** A request at `Util.go`'s declaration, with its answer by file. */
		const ask = async (
			over: Parameters<typeof handlerFor>[1],
			token: CancellationToken = CancellationToken.None,
		) => {
			const text = FILES[util];
			const document = TextDocument.create("file:///x", "apex", 1, text);
			return handlerFor({}, over)(
				{
					textDocument: { uri: pathToFileURL(path.join(root, util)).href },
					position: document.positionAt(text.indexOf("void go") + 6),
					context: { includeDeclaration: false },
				},
				token,
			);
		};

		const lineIn = (locations: unknown, file: string) => {
			if (!Array.isArray(locations)) {
				throw new Error(`no locations: ${String(locations)}`);
			}
			const found = (locations as Location[]).find(
				({ uri }) => fileURLToPath(uri) === path.join(root, file),
			);
			return found?.range.start.line;
		};

		/** `service`, with `edit` run after each read of `use`. */
		const editingAfterReads = (edit: (text: string) => string) => {
			const file = path.join(root, use);
			return {
				...service,
				readText: async (read: string) => {
					const text = await service.readText(read);
					if (read === file && text !== undefined) {
						service.documentChanged(file, edit(text));
					}
					return text;
				},
			};
		};

		const restore = async () => {
			service.documentClosed(path.join(root, use));
			await service.idle();
		};

		it("answers with offsets converted in the text they were found in, searching again after an edit", async () => {
			let edits = 0;
			const locations = await ask({
				service: editingAfterReads((text) =>
					edits++ === 0 ? `\n\n${text}` : text,
				),
			});
			await restore();

			// The second search read the edited text, and nothing changed after.
			expect(lineIn(locations, use)).toBe(4);
			expect(lineIn(locations, "user2/src/classes/UseToo.cls")).toBe(2);
		});

		it("converts offsets in the text searched when a closed file changes on disk after", async () => {
			const file = path.join(root, use);
			const locations = await ask({
				service: {
					...service,
					readText: async (read: string) => {
						const text = await service.readText(read);
						if (read === file) {
							fs.writeFileSync(file, `\n\n${FILES[use]}`);
						}
						return text;
					},
				},
			});
			fs.writeFileSync(file, FILES[use]);

			// Not the line that offset falls on in the text on disk now.
			expect(lineIn(locations, use)).toBe(2);
		});

		it("leaves out a file that changes during every search", async () => {
			const locations = await ask({
				service: editingAfterReads((text) => `\n${text}`),
			});
			await restore();

			expect(lineIn(locations, use)).toBeUndefined();
			expect(lineIn(locations, "user2/src/classes/UseToo.cls")).toBe(2);
			expect(lineIn(locations, "base/src/classes/Inner.cls")).toBe(2);
		});

		it("answers ContentModified when the document asked about changed", async () => {
			let calls = 0;
			const documents = {
				get: (uri: string) => {
					const text = fs.readFileSync(fileURLToPath(uri), "utf8");
					return TextDocument.create(
						uri,
						"apex",
						1,
						calls++ === 0 ? text : `${text}\n`,
					);
				},
			} as unknown as TextDocuments<TextDocument>;

			const answer = await ask({ documents });
			expect(answer).toBeInstanceOf(ResponseError);
			expect((answer as ResponseError).code).toBe(
				LSPErrorCodes.ContentModified,
			);
		});

		it("answers RequestCancelled once the client cancelled", async () => {
			const answer = await ask(
				{},
				{ ...CancellationToken.None, isCancellationRequested: true },
			);
			expect((answer as ResponseError).code).toBe(
				LSPErrorCodes.RequestCancelled,
			);
		});
	});
});
