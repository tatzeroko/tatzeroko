import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	generateTypings,
	normalizePath,
	originalPosition,
	parseProject,
	WorkspaceModel,
} from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeSymbol } from "../src/native-overlay/native-api";
import { resolveOriginalDefinition } from "../src/native-overlay/source-map";
import { createWorkspace } from "./apex";

const APEX = `public class Ctl {
	public class Row { @AuraEnabled public String name; }
	@AuraEnabled public static List<Row> find() { return null; }
}`;

const LABELS = `<?xml version="1.0" encoding="UTF-8"?>
<CustomLabels xmlns="http://soap.sforce.com/2006/04/metadata">
    <labels>
        <fullName>Greeting</fullName>
        <language>en_US</language>
        <value>Hello</value>
    </labels>
</CustomLabels>`;

/** Line and column of the first `needle` in `text`, zero-based. */
const at = (text: string, needle: string) => {
	const offset = text.indexOf(needle);
	const before = text.slice(0, offset);
	return {
		line: before.split("\n").length - 1,
		column: offset - before.lastIndexOf("\n") - 1,
	};
};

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

/** A symbol named `name` whose declaration starts at `start`. */
const symbolAt = (
	name: string,
	declarationPath: string,
	start: number,
): NativeSymbol =>
	({
		name,
		declarations: [
			{
				path: declarationPath,
				resolve: async () => ({ getStart: () => start }),
			},
		],
	}) as unknown as NativeSymbol;

describe("resolveOriginalDefinition", () => {
	let base: string;
	let realRoot: string;
	let linkedRoot: string;

	/** The virtual files of one project at `root`, and its shapes file. */
	const virtualFilesAt = (root: string) => {
		const ws = createWorkspace();
		ws.setModel(
			new WorkspaceModel([
				parseProject(
					`${root}/sfdx-project.json`,
					'{"packageDirectories":[{"path":"app"}]}',
				),
			]),
		);
		ws.update(`${root}/app/Ctl.cls`, APEX);
		ws.update(`${root}/app/labels/CustomLabels.labels-meta.xml`, LABELS);
		const { files } = generateTypings(
			{
				model: ws.model,
				apex: ws.apex,
				sobjects: ws.sobjects,
				lwc: ws.lwc,
				named: ws.named,
			},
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

	it("takes the length from the map when the generated name is longer", async () => {
		const { files } = virtualFilesAt(linkedRoot);
		const declaration = `${linkedRoot}/.tatzeroko-virtual/named.d.ts`;
		const text = files.get(declaration) as string;
		const exportName = "label$c$$Greeting";
		const start = text.indexOf(exportName);
		const authored = at(LABELS, "Greeting");

		expect(
			await resolveOriginalDefinition(
				files,
				symbolAt(exportName, declaration, start),
			),
		).toEqual({
			file: `${linkedRoot}/app/labels/CustomLabels.labels-meta.xml`,
			line: authored.line,
			column: authored.column,
			length: "Greeting".length,
		});
		// The end segment is where the mapped range stops.
		const generated = at(text, exportName);
		expect(
			originalPosition(
				files.get(`${declaration}.map`) as string,
				generated.line,
				generated.column + exportName.length,
			),
		).toMatchObject({
			line: authored.line,
			column: authored.column + "Greeting".length,
		});
	});

	it("keeps an Apex declaration's range as it was", async () => {
		const { files } = virtualFilesAt(linkedRoot);
		const declaration = `${linkedRoot}/.tatzeroko-virtual/apex/Ctl.find.d.ts`;
		const text = files.get(declaration) as string;
		const start = text.indexOf("find");
		const authored = at(APEX, "find");

		expect(
			await resolveOriginalDefinition(
				files,
				symbolAt("find", declaration, start),
			),
		).toEqual({
			file: `${linkedRoot}/app/Ctl.cls`,
			line: authored.line,
			column: authored.column,
			length: "find".length,
		});
	});
});
