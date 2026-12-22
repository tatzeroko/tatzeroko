import { describe, expect, it } from "vitest";
import {
	generateTypings,
	originalPosition,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { createWorkspace } from "./host";

// A mapped name's end must be the end of the name in its source file. The
// generated spelling can be longer (`Greeting` becomes `label$c$$Greeting`),
// and then a length taken from the generated text overruns the source.

const LABELS = `<?xml version="1.0" encoding="UTF-8"?>
<CustomLabels xmlns="http://soap.sforce.com/2006/04/metadata">
    <labels>
        <fullName>Greeting</fullName>
        <language>en_US</language>
        <value>Hello</value>
    </labels>
</CustomLabels>`;

const APEX = `public class Ctl {
	@AuraEnabled public static String find() { return null; }
}`;

const LABEL_FILE = "/w/app/labels/CustomLabels.labels-meta.xml";
const APEX_FILE = "/w/app/classes/Ctl.cls";

/** Line and column of the first `needle` in `text`, zero-based. */
const at = (text: string, needle: string) => {
	const offset = text.indexOf(needle);
	const before = text.slice(0, offset);
	return {
		line: before.split("\n").length - 1,
		column: offset - before.lastIndexOf("\n") - 1,
	};
};

const generatedTypings = () => {
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	ws.update(LABEL_FILE, LABELS);
	ws.update(APEX_FILE, APEX);
	return generateTypings(
		{
			model: ws.model,
			apex: ws.apex,
			sobjects: ws.sobjects,
			lwc: ws.lwc,
			named: ws.named,
		},
		ws.model.projects[0],
	);
};

describe("generated declaration maps", () => {
	it("ends a name from another file at the authored name", () => {
		const { files } = generatedTypings();
		const declaration = "/w/.tatzeroko-virtual/named.d.ts";
		const text = files[declaration] as string;
		const map = files[`${declaration}.map`] as string;
		const exportName = "label$c$$Greeting";
		const start = at(text, exportName);
		const authored = at(LABELS, "Greeting");

		expect(originalPosition(map, start.line, start.column)).toMatchObject(
			authored,
		);
		expect(
			originalPosition(map, start.line, start.column + exportName.length),
		).toMatchObject({
			line: authored.line,
			column: authored.column + "Greeting".length,
		});
	});

	it("keeps a declaration from the project's Apex file unchanged", () => {
		const { files } = generatedTypings();
		const declaration = "/w/.tatzeroko-virtual/apex/Ctl.find.d.ts";
		const text = files[declaration] as string;
		const map = files[`${declaration}.map`] as string;
		const start = at(text, "find");
		const authored = at(APEX, "find");

		expect(originalPosition(map, start.line, start.column)).toMatchObject(
			authored,
		);
		expect(
			originalPosition(map, start.line, start.column + "find".length),
		).toMatchObject({
			line: authored.line,
			column: authored.column + "find".length,
		});
	});
});
