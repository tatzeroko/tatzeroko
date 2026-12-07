import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	normalizePath,
	parseProject,
	SemanticWorkspace,
	WorkspaceModel,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeSymbol } from "../src/native-overlay/native-api";
import { resolveOriginalDefinition } from "../src/native-overlay/source-map";

const APEX = `public class Ctl {
	public class Row { @AuraEnabled public String name; }
	@AuraEnabled public static List<Row> find() { return null; }
}`;

/** A symbol declared at `name` in `declarationPath`, as the compiler gives one. */
const symbolIn = (declarationPath: string, text: string): NativeSymbol =>
	({
		name: "name",
		declarations: [
			{
				path: declarationPath,
				resolve: async () => ({ getStart: () => text.indexOf("name:") }),
			},
		],
	}) as unknown as NativeSymbol;

describe("resolveOriginalDefinition", () => {
	let base: string;
	let realRoot: string;
	let linkedRoot: string;

	/** The virtual files of one project at `root`, and its shapes file. */
	const virtualFilesAt = (root: string) => {
		const ws = new SemanticWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${root}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"app"}]}',
				),
			]),
		);
		ws.update(`${root}/app/Ctl.cls`, APEX);
		const { files } = generateTypings(
			{ model: ws.model, index: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
			ws.model.projects[0],
		);
		const shapes = `${root}/.tatzeroko-virtual/shapes.d.ts`;
		return { files: new Map(Object.entries(files)), shapes };
	};

	beforeEach(() => {
		base = normalizePath(
			fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "TZ Map "))),
		);
		realRoot = `${base}/Real`;
		linkedRoot = `${base}/Linked`;
		fs.mkdirSync(realRoot);
		fs.symlinkSync(realRoot, linkedRoot);
	});

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("finds a declaration by its path in any case, or through a link", async () => {
		const { files, shapes } = virtualFilesAt(linkedRoot);
		const text = files.get(shapes) as string;
		const expected = { file: `${linkedRoot}/app/Ctl.cls`, line: 1 };

		for (const compilerPath of [
			shapes,
			shapes.toLowerCase(),
			shapes.replace(linkedRoot, realRoot),
			shapes.replace(linkedRoot, realRoot).toLowerCase(),
		]) {
			expect(
				await resolveOriginalDefinition(files, symbolIn(compilerPath, text)),
			).toMatchObject(expected);
		}
	});

	it("prefers the file named as written to one reached through a link", async () => {
		// Both folders are in the workspace: the linked one first.
		const linked = virtualFilesAt(linkedRoot);
		const real = virtualFilesAt(realRoot);
		const files = new Map([...linked.files, ...real.files]);
		const text = real.files.get(real.shapes) as string;

		expect(
			await resolveOriginalDefinition(files, symbolIn(real.shapes, text)),
		).toMatchObject({ file: `${realRoot}/app/Ctl.cls` });
	});

	it("gives nothing for a path no virtual file has", async () => {
		const { files, shapes } = virtualFilesAt(linkedRoot);
		const text = files.get(shapes) as string;
		const elsewhere = shapes.replace(linkedRoot, `${base}/Gone`);

		expect(
			await resolveOriginalDefinition(files, symbolIn(elsewhere, text)),
		).toBeUndefined();
	});
});
