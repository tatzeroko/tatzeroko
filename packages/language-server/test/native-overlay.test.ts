import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	normalizePath,
	parseProject,
	WorkspaceModel,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNativeOverlay, type NativeOverlay } from "../src/native-overlay";
import { createWorkspace } from "./apex";

// TATZEROKO_NATIVE_TYPESCRIPT runs the suite against another TypeScript 7
// package, such as the one inside a newer TypeScript 7 extension.
const typescript =
	process.env.TATZEROKO_NATIVE_TYPESCRIPT ??
	path.dirname(require.resolve("typescript-native/package.json"));

const APEX = `public class Ctl {
	public class Row { @AuraEnabled public String name; @AuraEnabled public List<Row> kids; }
	@AuraEnabled public static List<Row> find(String q) { return null; }
}`;
const SCRIPT = `/* æøå 😀 */ import find from "@salesforce/apex/Ctl.find";
export async function f() {
	const list = await find({ q: "" });
	list[0].kids[0].name;
	list[0].gone;
}
`;

describe("NativeOverlay", () => {
	let root: string;
	let overlay: NativeOverlay;
	let logs: string[];
	const open = new Map<string, string>();
	const at = (file: string) => `${root}/${file}`;
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
		return at(file);
	};
	const typings = (apex: string) => {
		const ws = createWorkspace();
		const manifest = '{"packageDirectories":[{"path":"app"}]}';
		ws.setModel(
			new WorkspaceModel([parseProject(at("sfdx-project.json"), manifest)]),
		);
		ws.update(at("app/Ctl.cls"), apex);
		return ws.model.projects.map((project) =>
			generateTypings(
				{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
				project,
			),
		);
	};
	const codes = async (file: string) =>
		(await overlay.diagnostics(file))?.map(({ code }) => code);

	beforeEach(() => {
		// Capitals and a space: paths come back in lower case on some systems.
		root = normalizePath(
			fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "TZ Native "))),
		);
		logs = [];
		open.clear();
		write(
			"app/lwc/jsconfig.json",
			'{ // comment\n"compilerOptions":{"checkJs":true,"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","types":[],"paths":{"own/*":["./own/*"]},},"include":["**/*.js","../../.sfdx/typings/lwc/**/*.d.ts"]}',
		);
		write("app/lwc/own/thing.js", "export const thing = 1;\n");
		write(
			".sfdx/typings/lwc/apex/Ctl.d.ts",
			'declare module "@salesforce/apex/Ctl.find" { export default function find(p: any): Promise<any>; }',
		);
		overlay = createNativeOverlay({
			typescript,
			openText: (file) => open.get(file),
			openFiles: () => [...open.keys()],
			log: (message) => logs.push(message),
		});
		overlay.setTypings(typings(APEX));
	});

	afterEach(() => {
		overlay.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});

	const listing = () => fs.readdirSync(root, { recursive: true }).sort();

	it("checks scripts against Apex types, over sfdx stubs, without writing", async () => {
		const file = write("app/lwc/main/main.js", SCRIPT);
		const before = listing();
		const found = await overlay.diagnostics(file);
		expect(logs).toEqual([]);
		expect(found?.map((d) => [d.code, SCRIPT.slice(d.start, d.end)])).toEqual([
			[2339, "gone"],
		]);
		expect(listing()).toEqual(before);
	}, 30000);

	it("tells a parameter the types give a type from one they do not", async () => {
		const script = `import find from "@salesforce/apex/Ctl.find";
find({ q: "" }).then((list) => list);
export const control = (value) => value;
`;
		const file = write("app/lwc/c/c.js", script);
		expect(
			await overlay.typedAt(file, [
				script.indexOf("list)"),
				script.indexOf("value)"),
			]),
		).toEqual([true, false]);
		expect(await codes(file)).toEqual([7006]);
	});

	/**
	 * Each implicit `any` error of a script's typed report, and whether its
	 * place reads as typed, asked where the extension asks.
	 */
	const implicitAny = async (script: string) => {
		const file = write("app/lwc/c/c.js", script);
		overlay.documentOpened(file);
		const found = ((await overlay.diagnostics(file)) ?? []).filter(({ code }) =>
			[7006, 7019, 7031].includes(code),
		);
		const typed = await overlay.typedAt(
			file,
			found.map(({ code, start, end }) => (code === 7019 ? end - 1 : start)),
		);
		return found.map(({ code, start, end }, index) => [
			code,
			script.slice(start, end),
			typed?.[index],
		]);
	};

	// What a legitimate error's place reads as must never count as a type.
	it("reads no legitimately implicit any as typed", async () => {
		const found = await implicitAny(`
export const a = (x) => x;
export const b = ({ p }) => p;
export const c = ({ p: q }) => q;
export const d = ([p]) => p;
export const e = (...r) => r;
export const f = (... spaced) => spaced;
export const g = ({ p: { q } }) => q;
export const h = ([p, ...r]) => [p, r];
export const i = (...[p, q]) => [p, q];
export const j = ({ p = [] }) => p;
export const k = (x = []) => x;
export const l = (x = [[]]) => x;
export const m = (x = [null]) => x;
export const n = ([p = []]) => p;
export function o(...args) { return args; }
export const q = (x = null) => x;
export const r = (...{ length }) => length;
`);

		expect(found).toHaveLength(16);
		expect(found.filter(([, , isTyped]) => isTyped !== false)).toEqual([]);
	});

	it("reads callback parameters, bindings and rest the types give as typed", async () => {
		const script = `import find from "@salesforce/apex/Ctl.find";
find({ q: "" }).then(([first]) => first);
find({ q: "" }).then(([{ name }]) => name);
find({ q: "" }).then((...rest) => rest);
find({ q: "" }).then((... spaced) => spaced);
`;
		const file = write("app/lwc/c/c.js", script);

		// The control: none is an error with the types.
		expect(await codes(file)).toEqual([]);
		expect(
			await overlay.typedAt(
				file,
				["first]", "name }", "rest)", "spaced)"].map((at) =>
					script.indexOf(at),
				),
			),
		).toEqual([true, true, true, true]);
	});

	it("knows the type and Apex declaration of a member", async () => {
		const file = write("app/lwc/main/main.js", SCRIPT);
		const hover = await overlay.hover(file, SCRIPT.indexOf("name;") + 1);
		expect(hover).toMatchObject({ name: "name", type: "string" });
		expect(hover?.definition).toMatchObject({
			file: at("app/Ctl.cls"),
			line: 1,
			column: APEX.split("\n")[1].indexOf("name"),
		});
		const list = await overlay.hover(file, SCRIPT.indexOf("list =") + 1);
		expect(list).toMatchObject({ name: "list", type: "Ctl_Row[]" });
	}, 30000);

	it("maps a member to its moved declaration after new typings", async () => {
		const file = write("app/lwc/main/main.js", SCRIPT);
		const offset = SCRIPT.indexOf("name;") + 1;
		expect((await overlay.hover(file, offset))?.definition?.line).toBe(1);
		overlay.setTypings(typings(`// moved\n${APEX}`));
		expect((await overlay.hover(file, offset))?.definition).toMatchObject({
			file: at("app/Ctl.cls"),
			line: 2,
		});
	}, 30000);

	it("maps declarations back through a linked project folder", async () => {
		// The compiler resolves the link; the declarations keep the linked path.
		const realRoot = root;
		const linkedRoot = `${realRoot} Link`;
		fs.symlinkSync(realRoot, linkedRoot);
		root = linkedRoot;
		const linked = createNativeOverlay({
			typescript,
			openText: () => undefined,
			log: (message) => logs.push(message),
		});
		try {
			linked.setTypings(typings(APEX));
			const file = write("app/lwc/main/main.js", SCRIPT);
			const hover = await linked.hover(file, SCRIPT.indexOf("name;") + 1);
			expect(hover?.definition).toMatchObject({
				file: `${linkedRoot}/app/Ctl.cls`,
				line: 1,
			});
			expect(logs).toEqual([]);
		} finally {
			linked.dispose();
			root = realRoot;
			fs.rmSync(linkedRoot);
		}
	}, 30000);

	it("follows unsaved text and new declarations", async () => {
		const file = write("app/lwc/main/main.js", SCRIPT);
		expect(await codes(file)).toEqual([2339]);
		open.set(file, SCRIPT.replace("list[0].gone", "list[0].name"));
		overlay.documentChanged(file);
		expect(await codes(file)).toEqual([]);
		overlay.setTypings(typings(APEX.replace("String name", "String title")));
		expect(await codes(file)).toEqual([2339, 2339]);
	}, 30000);

	it("keeps the user's own paths", async () => {
		const file = write(
			"app/lwc/main/main.js",
			'import { thing } from "own/thing"; thing.toFixed();\n',
		);
		expect(await codes(file)).toEqual([]);
	}, 30000);

	describe("files changed on disk while closed", () => {
		// The helper passes Apex types on, so only the overlay's types make the
		// script's last line an error.
		const HELPER =
			'import find from "@salesforce/apex/Ctl.find";\nexport const load = find;\n';
		const USE = (from: string) =>
			`import { load } from "${from}";\nexport async function f() {\n\tconst list = await load({ q: "" });\n\tlist[0].name;\n\tlist[0].gone;\n}\n`;
		const remove = (file: string) => {
			fs.rmSync(at(file), { recursive: true });
			return at(file);
		};

		it("sees a module created, changed and deleted, with its types", async () => {
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			expect(await codes(main)).toEqual([2307]);

			const util = write("app/lwc/util/util.js", "export const other = 1;\n");
			overlay.filesChanged([{ file: util, kind: "created" }]);
			expect(await codes(main)).toEqual([2305]);

			write("app/lwc/util/util.js", HELPER);
			overlay.filesChanged([{ file: util, kind: "changed" }]);
			expect(await codes(main)).toEqual([2339]);
			const name = USE("../util/util").indexOf("name;") + 1;
			expect((await overlay.hover(main, name))?.definition).toMatchObject({
				file: at("app/Ctl.cls"),
				line: 1,
			});

			overlay.filesChanged([
				{ file: remove("app/lwc/util/util.js"), kind: "deleted" },
			]);
			expect(await codes(main)).toEqual([2307]);

			// Created again, in a later update than its deletion, with contents
			// no earlier version had.
			write(
				"app/lwc/util/util.js",
				`${HELPER}export const recreatedOnDisk = 1;\n`,
			);
			overlay.filesChanged([{ file: util, kind: "created" }]);
			expect(await codes(main)).toEqual([2339]);
			expect((await overlay.hover(main, name))?.definition).toMatchObject({
				file: at("app/Ctl.cls"),
				line: 1,
			});
			const utilText = fs.readFileSync(util, "utf8");
			const marker = utilText.indexOf("recreatedOnDisk") + 1;
			expect(await overlay.hover(util, marker)).toMatchObject({
				name: "recreatedOnDisk",
			});
			expect(logs).toEqual([]);
		}, 30000);

		it("sees a module in a folder moved, reported as folder events", async () => {
			const main = write("app/lwc/main/main.js", USE("../moved/util"));
			write("app/lwc/util/util.js", HELPER);
			expect(await codes(main)).toEqual([2307]);
			fs.renameSync(at("app/lwc/util"), at("app/lwc/moved"));
			overlay.filesChanged([
				{ file: at("app/lwc/util"), kind: "deleted" },
				{ file: at("app/lwc/moved"), kind: "created" },
			]);
			expect(await codes(main)).toEqual([2339]);
		}, 30000);

		it("sees a module in a folder copied in, reported as one event", async () => {
			const main = write("app/lwc/main/main.js", USE("../copied/util"));
			expect(await codes(main)).toEqual([2307]);
			write("app/lwc/copied/util.js", HELPER);
			overlay.filesChanged([{ file: at("app/lwc/copied"), kind: "created" }]);
			expect(await codes(main)).toEqual([2339]);
			expect(logs).toEqual([]);
		}, 30000);

		it("sees a renamed module and a deleted folder", async () => {
			const main = write("app/lwc/main/main.js", USE("../moved/util"));
			const util = write("app/lwc/util/util.js", HELPER);
			expect(await codes(main)).toEqual([2307]);

			fs.mkdirSync(at("app/lwc/moved"));
			fs.renameSync(util, at("app/lwc/moved/util.js"));
			overlay.filesChanged([
				{ file: util, kind: "deleted" },
				{ file: at("app/lwc/moved/util.js"), kind: "created" },
			]);
			expect(await codes(main)).toEqual([2339]);

			// Editors report a deleted folder once, not each file in it.
			overlay.filesChanged([
				{ file: remove("app/lwc/moved"), kind: "deleted" },
			]);
			expect(await codes(main)).toEqual([2307]);
		}, 30000);

		it("sees a declaration file the config includes, created on disk", async () => {
			const main = write(
				"app/lwc/main/main.js",
				"export const x = GLOBAL_LIMIT;\n",
			);
			expect(await codes(main)).toEqual([2304]);
			const declarations = write(
				".sfdx/typings/lwc/globals.d.ts",
				"declare const GLOBAL_LIMIT: number;\n",
			);
			overlay.filesChanged([{ file: declarations, kind: "created" }]);
			expect(await codes(main)).toEqual([]);
		}, 30000);

		it("sees a file deleted and created again before the next answer", async () => {
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			const util = write("app/lwc/util/util.js", "export const other = 1;\n");
			expect(await codes(main)).toEqual([2305]);
			remove("app/lwc/util/util.js");
			write("app/lwc/util/util.js", HELPER);
			overlay.filesChanged([
				{ file: util, kind: "deleted" },
				{ file: util, kind: "created" },
			]);
			expect(await codes(main)).toEqual([2339]);
		}, 30000);

		it("sees a module whose creation is reported as a change", async () => {
			// As VS Code's watcher on macOS sometimes reports a new file.
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			expect(await codes(main)).toEqual([2307]);
			const util = write("app/lwc/util/util.js", HELPER);
			overlay.filesChanged([{ file: util, kind: "changed" }]);
			expect(await codes(main)).toEqual([2339]);
		}, 30000);

		it("keeps unsaved text of a file changed or deleted on disk", async () => {
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			const util = write("app/lwc/util/util.js", "export const other = 1;\n");
			open.set(util, HELPER);
			overlay.documentOpened(util);
			expect(await codes(main)).toEqual([2339]);

			write("app/lwc/util/util.js", "export const other = 2;\n");
			overlay.filesChanged([{ file: util, kind: "changed" }]);
			expect(await codes(main)).toEqual([2339]);

			overlay.filesChanged([
				{ file: remove("app/lwc/util/util.js"), kind: "deleted" },
			]);
			expect(await codes(main)).toEqual([2339]);
			expect(await codes(util)).toEqual([]);

			// Closed without saving: the disk has the last word.
			open.delete(util);
			overlay.documentChanged(util);
			expect(await codes(main)).toEqual([2307]);
			expect(logs).toEqual([]);
		}, 30000);

		it("sees a file created in a folder deleted in the same batch", async () => {
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			write("app/lwc/util/util.js", "export const other = 1;\n");
			expect(await codes(main)).toEqual([2305]);
			remove("app/lwc/util");
			const util = write("app/lwc/util/util.js", HELPER);
			overlay.filesChanged([
				{ file: at("app/lwc/util"), kind: "deleted" },
				{ file: util, kind: "created" },
			]);
			expect(await codes(main)).toEqual([2339]);
			expect(await codes(main)).toEqual([2339]);
		}, 30000);

		it("keeps open files of a folder deleted on disk", async () => {
			const main = write("app/lwc/main/main.js", USE("../util/util"));
			const util = write("app/lwc/util/util.js", "export const other = 1;\n");
			open.set(util, HELPER);
			overlay.documentOpened(util);
			expect(await codes(main)).toEqual([2339]);

			overlay.filesChanged([{ file: remove("app/lwc/util"), kind: "deleted" }]);
			expect(await codes(main)).toEqual([2339]);
			expect(await codes(util)).toEqual([]);

			// A new session finds the open file only in the editor.
			overlay.setTypings(
				typings(
					`${APEX}\npublic class Added { @AuraEnabled public static String go() { return null; } }`,
				),
			);
			expect(await codes(main)).toEqual([2339]);
			expect(await codes(util)).toEqual([]);
			expect(logs).toEqual([]);
		}, 30000);

		it("starts again from a config changed on disk", async () => {
			const main = write("app/lwc/main/main.js", USE("lib/util"));
			write("app/lwc/util/util.js", HELPER);
			expect(await codes(main)).toEqual([2307]);
			const config = at("app/lwc/jsconfig.json");
			fs.writeFileSync(
				config,
				fs
					.readFileSync(config, "utf8")
					.replace(
						'"own/*":["./own/*"]',
						'"own/*":["./own/*"],"lib/*":["./util/*"]',
					),
			);
			overlay.filesChanged([{ file: config, kind: "changed" }]);
			expect(await codes(main)).toEqual([2339]);
			expect(logs).toEqual([]);
		}, 30000);

		it("sees files created while new declarations arrive", async () => {
			const main = write(
				"app/lwc/main/main.js",
				`${USE("../util/util")}export const x = GLOBAL_LIMIT;\n`,
			);
			const util = write("app/lwc/util/util.js", HELPER);
			expect(await codes(main)).toEqual([2339, 2304]);
			// The same module with another field: the session is kept.
			overlay.setTypings(typings(APEX.replace("String name", "String title")));
			const declarations = write(
				".sfdx/typings/lwc/globals.d.ts",
				"declare const GLOBAL_LIMIT: number;\n",
			);
			overlay.filesChanged([
				{ file: declarations, kind: "created" },
				{ file: util, kind: "changed" },
			]);
			expect(await codes(main)).toEqual([2339, 2339]);
		}, 30000);
	});

	it("answers nothing without a config, a project or a usable TypeScript", async () => {
		fs.rmSync(at("app/lwc/jsconfig.json"));
		const file = write("app/lwc/main/main.js", SCRIPT);
		expect(await codes(file)).toBeUndefined();
		expect(await codes("/elsewhere/a.js")).toBeUndefined();
		const none = createNativeOverlay({
			typescript: at("nothing"),
			openText: () => undefined,
		});
		none.setTypings(typings(APEX));
		write("app/lwc/jsconfig.json", "{}");
		expect(await none.diagnostics(file)).toBeUndefined();
		none.dispose();
	}, 30000);
});
