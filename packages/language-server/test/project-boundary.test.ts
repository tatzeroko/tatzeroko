import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CancellationToken,
	type CompletionItem,
	type Connection,
	type SignatureHelp,
	type TextDocumentPositionParams,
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

type Handler = (
	params: TextDocumentPositionParams,
	token: CancellationToken,
) => unknown;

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
	`public class ${name} {\n\tvoid run() {\n\t\t${call}(1);\n\t}\n}\n`;

// `alpha` declares `Util`; `beta` declares one in its namespace; `gamma`
// declares neither and no dependency; `user` depends on `alpha` and
// `nsuser` on `beta`. Issue #289.
const FILES: Record<string, string> = {
	"alpha/sfdx-project.json": manifest("alpha"),
	"alpha/src/classes/Util.cls":
		"public class Util {\n\tpublic static void go(Integer n) {}\n\tpublic class Nested {}\n}\n",
	"alpha/src/classes/Base.cls":
		"public virtual class Base {\n\tpublic void act() {}\n\tpublic void act(String s) {}\n}\n",
	"alpha/src/classes/AlphaCaller.cls": CALLER("AlphaCaller"),
	"alpha/src/classes/Chain.cls":
		"public class Chain {\n\tpublic static Thing inst;\n}\n",
	"beta/sfdx-project.json": manifest("beta", [], "beta"),
	"beta/src/classes/Util.cls":
		"global class Util {\n\tglobal static void go(Integer n) {}\n}\n",
	"gamma/sfdx-project.json": manifest("gamma"),
	"gamma/src/classes/GammaCaller.cls": CALLER("GammaCaller"),
	"gamma/src/classes/GammaNames.cls":
		"public class GammaNames {\n\tvoid run(Integer count) {\n\t\tString local = '';\n\t\t\n\t\tChain.inst.here();\n\t}\n}\n",
	"gamma/src/classes/Thing.cls":
		"public class Thing {\n\tpublic void here() {}\n}\n",
	"gamma/src/classes/Local.cls":
		"public class Local extends Base {\n\tpublic void act(Integer i) {}\n\tpublic void own() {}\n\tvoid run() {\n\t\tthis.act(1);\n\t\tthis.own();\n\t}\n}\n",
	"user/sfdx-project.json": manifest("user", ["alpha"]),
	"user/src/classes/UserCaller.cls": CALLER("UserCaller"),
	"nsuser/sfdx-project.json": manifest("nsuser", ["beta"], "nsu"),
	"nsuser/src/classes/NsCaller.cls": CALLER("NsCaller", "beta.Util.go"),
	// `ttop` reaches `alpha` through `tmid`, as Salesforce works it out;
	// `tlist` lists `tmid` without asking for that.
	"tmid/sfdx-project.json": manifest("tmid", ["alpha"]),
	"ttop/sfdx-project.json": manifest("ttop", ["tmid"], undefined, true),
	"ttop/src/classes/TopCaller.cls": CALLER("TopCaller"),
	"tlist/sfdx-project.json": manifest("tlist", ["tmid"]),
	"tlist/src/classes/ListCaller.cls": CALLER("ListCaller"),
	// Apex outside every project.
	"loose/classes/Loose.cls": CALLER("Loose"),
	// Two packages of one project; `app` does not declare `lib`. The project
	// is the boundary, as for definitions.
	"mono/sfdx-project.json": JSON.stringify({
		packageDirectories: [
			{ path: "lib", package: "lib", versionNumber: "1.0.0.NEXT" },
			{ path: "app", package: "app", versionNumber: "1.0.0.NEXT" },
		],
	}),
	"mono/lib/classes/Lib.cls":
		"public class Lib {\n\tpublic static void go(Integer n) {}\n}\n",
	"mono/app/classes/App.cls": CALLER("App", "Lib.go"),
};

describe("completion, signature help and hover across projects", () => {
	let root: string;
	let service: WorkspaceService;

	beforeAll(async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-boundary-"));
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
		await service.initialize();
	});

	afterAll(() => {
		service.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});

	/** The handlers as the server registers them, over `service`. */
	const handlersFor = (options: ServerOptions): Map<string, Handler> => {
		const handlers = new Map<string, Handler>();
		const connection = new Proxy(
			{},
			{
				get:
					(_, name) =>
					(handler: Handler): void => {
						handlers.set(String(name), handler);
					},
			},
		) as unknown as Connection;
		const documents = {
			get: (uri: string) =>
				TextDocument.create(
					uri,
					"apex",
					1,
					fs.readFileSync(fileURLToPath(uri), "utf8"),
				),
		} as unknown as TextDocuments<TextDocument>;
		decorateLanguageHandlers({
			connection,
			documents,
			state: {
				service,
				options,
				connected: createConnectedSchemas(),
				canWatchFiles: false,
				canFollowWorkspaceFolders: false,
			},
			lastEdit: () => undefined,
		});
		return handlers;
	};

	/** What `request` answers right after `needle` in `file`. */
	const ask = async (
		request: "onCompletion" | "onSignatureHelp" | "onHover",
		file: string,
		needle: string,
		options: ServerOptions = {},
	) => {
		const text = FILES[file];
		const document = TextDocument.create("file:///x", "apex", 1, text);
		const handler = handlersFor(options).get(request);
		if (!handler) {
			throw new Error(`no ${request} handler registered`);
		}
		return await handler(
			{
				textDocument: { uri: pathToFileURL(path.join(root, file)).href },
				position: document.positionAt(text.indexOf(needle) + needle.length),
			},
			CancellationToken.None,
		);
	};
	const labels = async (file: string, needle: string, options = {}) =>
		(
			((await ask("onCompletion", file, needle, options)) ??
				[]) as CompletionItem[]
		)
			.map(({ label }) => label)
			.sort();
	const signatures = async (file: string, needle: string, options = {}) =>
		(
			((await ask("onSignatureHelp", file, needle, options)) as
				| SignatureHelp
				| undefined) ?? { signatures: [] }
		).signatures.map(({ label }) => label);

	const GAMMA = "gamma/src/classes/GammaCaller.cls";

	it("gives nothing from a project the asker does not depend on (#289)", async () => {
		expect(await labels(GAMMA, "Util.")).toEqual([]);
		expect(await signatures(GAMMA, "Util.go(")).toEqual([]);
		expect(await ask("onHover", GAMMA, "Util.g")).toBeNull();
	});

	it("answers within the asker's own project", async () => {
		const alpha = "alpha/src/classes/AlphaCaller.cls";
		expect(await labels(alpha, "Util.")).toEqual(["Nested", "go"]);
		expect(await signatures(alpha, "Util.go(")).toEqual(["void go(Integer n)"]);
	});

	it("answers across packages of one project, as definitions do", async () => {
		const app = "mono/app/classes/App.cls";
		expect(await labels(app, "Lib.")).toEqual(["go"]);
		expect(await signatures(app, "Lib.go(")).toEqual(["void go(Integer n)"]);
	});

	it("answers along a declared package dependency", async () => {
		const user = "user/src/classes/UserCaller.cls";
		expect(await labels(user, "Util.")).toEqual(["Nested", "go"]);
		expect(await signatures(user, "Util.go(")).toEqual(["void go(Integer n)"]);
	});

	it("answers along a dependency Salesforce works out transitively", async () => {
		const top = "ttop/src/classes/TopCaller.cls";
		expect(await labels(top, "Util.")).toEqual(["Nested", "go"]);
		expect(await signatures(top, "Util.go(")).toEqual(["void go(Integer n)"]);
		const list = "tlist/src/classes/ListCaller.cls";
		expect(await labels(list, "Util.")).toEqual([]);
		expect(await signatures(list, "Util.go(")).toEqual([]);
	});

	it("gives a file outside every project nothing from a project", async () => {
		// As definitions: no project of its own, so no dependency either.
		const loose = "loose/classes/Loose.cls";
		expect(await labels(loose, "Util.")).toEqual([]);
		expect(await signatures(loose, "Util.go(")).toEqual([]);
		expect(await labels(loose, "Util.", { crossProjectApex: true })).toEqual([
			"Nested",
			"go",
		]);
	});

	it("keeps locals and the project's own types where a statement starts", async () => {
		const names = await labels(
			"gamma/src/classes/GammaNames.cls",
			"String local = '';\n\t\t",
		);
		expect(names).toEqual(
			expect.arrayContaining(["count", "local", "run", "GammaNames", "Thing"]),
		);
		for (const undeclared of ["Util", "AlphaCaller", "Base", "Chain"]) {
			expect(names).not.toContain(undeclared);
		}
	});

	// #292: only the declarations of the items are checked, not the types
	// the receiver went through, so a chain through `alpha`'s `Chain` still
	// lists `gamma`'s own `Thing`.
	it.fails("gives nothing after a chain through an undeclared type (#292)", async () => {
		expect(
			await labels("gamma/src/classes/GammaNames.cls", "Chain.inst."),
		).toEqual([]);
	});

	it("answers a namespaced type along a declared dependency", async () => {
		const nsuser = "nsuser/src/classes/NsCaller.cls";
		expect(await labels(nsuser, "beta.Util.")).toEqual(["go"]);
		expect(await signatures(nsuser, "beta.Util.go(")).toEqual([
			"void go(Integer n)",
		]);
	});

	it("answers across undeclared projects when crossProjectApex is on", async () => {
		const options = { crossProjectApex: true };
		expect(await labels(GAMMA, "Util.", options)).toEqual(["Nested", "go"]);
		expect(await signatures(GAMMA, "Util.go(", options)).toEqual([
			"void go(Integer n)",
		]);
	});

	it("leaves out a name or call whose overloads cross the boundary, rather than part of them", async () => {
		// `Local.act(Integer)` overloads `Base.act` of the undeclared `alpha`:
		// a part of the overloads would be counted and selected wrongly.
		const local = "gamma/src/classes/Local.cls";
		expect(await labels(local, "this.")).toEqual(["own", "run"]);
		// Where a statement starts, members of the enclosing types too.
		const names = await labels(local, "this.act(1);\n\t\t");
		expect(names).toContain("own");
		expect(names).not.toContain("act");
		expect(
			await labels(local, "this.act(1);\n\t\t", { crossProjectApex: true }),
		).toContain("act");
		expect(await signatures(local, "this.act(")).toEqual([]);
		expect(await signatures(local, "this.own(")).toEqual(["void own()"]);
		expect(await labels(local, "this.", { crossProjectApex: true })).toEqual([
			"act",
			"own",
			"run",
		]);
		expect(
			await signatures(local, "this.act(", { crossProjectApex: true }),
		).toHaveLength(3);
	});
});
