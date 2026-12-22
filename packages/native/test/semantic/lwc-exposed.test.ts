import { describe, expect, it } from "vitest";
import {
	type HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { createWorkspace } from "./host";

/** A bundle's metadata, as Salesforce writes it, for an exposed or hidden component. */
const meta = (isExposed: boolean) => `<?xml version="1.0" encoding="UTF-8"?>
<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata">
	<apiVersion>60.0</apiVersion>
	<isExposed>${isExposed}</isExposed>
</LightningComponentBundle>
`;

const HOST = "/w/app/lwc/host/host.js";
const THING = "/w/ns/src/lwc/thing/thing.js";
const THING_META = "/w/ns/src/lwc/thing/thing.js-meta.xml";
const SCRIPT = "export default class Thing {}\n";

/** A host of the root project, which has no namespace, importing `ns/thing`. */
const HOST_TEXT =
	'import Thing from "ns/thing";\nexport default class Host {}\n';

function workspace(files: Record<string, string>) {
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
			parseProject(
				"/w/ns/sfdx-project.json",
				'{"namespace":"ns","packageDirectories":[{"path":"src"}]}',
			),
		]),
	);
	for (const [file, text] of Object.entries(files)) {
		ws.update(file, text);
	}

	return ws;
}

/** What `ns/thing` in the root project's host stands for. */
const definitions = (ws: HostWorkspace) =>
	ws.definitions(HOST, HOST_TEXT, HOST_TEXT.indexOf("ns/thing"));

const files = (extra: Record<string, string> = {}) => ({
	[HOST]: HOST_TEXT,
	[THING]: SCRIPT,
	...extra,
});

describe("a component of another namespace", () => {
	it("resolves when its bundle is exposed", () => {
		const ws = workspace(files({ [THING_META]: meta(true) }));
		expect(definitions(ws)).toEqual([{ file: THING, offset: 0, length: 0 }]);
	});

	it("does not resolve when its bundle is not exposed", () => {
		const ws = workspace(files({ [THING_META]: meta(false) }));
		expect(definitions(ws)).toEqual([]);
	});

	it("does not resolve when its metadata is missing", () => {
		const ws = workspace(files());
		expect(definitions(ws)).toEqual([]);
	});

	it("follows its metadata as it is indexed, changed and removed", () => {
		const ws = workspace(files({ [THING_META]: meta(false) }));
		expect(definitions(ws)).toEqual([]);
		// Exposing it is a change to generated declarations.
		expect(ws.update(THING_META, meta(true))).toBe(true);
		expect(definitions(ws)).toEqual([{ file: THING, offset: 0, length: 0 }]);
		expect(ws.update(THING_META, meta(true))).toBe(false);
		expect(ws.update(THING_META, meta(false))).toBe(true);
		expect(definitions(ws)).toEqual([]);
		expect(ws.update(THING_META, meta(true))).toBe(true);
		ws.remove(THING_META);
		expect(definitions(ws)).toEqual([]);
	});
});

describe("what a bundle's metadata says", () => {
	const resolves = (body: string) =>
		definitions(workspace(files({ [THING_META]: body }))).length > 0;

	it("counts only the element Salesforce accepts", () => {
		expect(resolves(meta(true))).toBe(true);
		expect(
			resolves(
				"<LightningComponentBundle><isExposed> true </isExposed></LightningComponentBundle>",
			),
		).toBe(true);
		expect(resolves(meta(false))).toBe(false);
		expect(resolves("<LightningComponentBundle/>")).toBe(false);
		expect(resolves("")).toBe(false);
		// A flag inside a truncated bundle does not make the bundle exposed.
		expect(
			resolves("<LightningComponentBundle><isExposed>true</isExposed>"),
		).toBe(false);
		// A commented-out element is not what the bundle says.
		expect(resolves("<!-- <isExposed>true</isExposed> -->")).toBe(false);
		// Anything but the word Salesforce writes exposes nothing.
		expect(resolves("<isExposed>yes</isExposed>")).toBe(false);
	});
});

describe("a component of the same package", () => {
	it("resolves whether or not its bundle is exposed", () => {
		const local = "/w/app/lwc/local/local.js";
		const localMeta = "/w/app/lwc/local/local.js-meta.xml";
		const host = 'import Local from "c/local";\nexport default class Host {}\n';
		const ws = workspace({
			[HOST]: host,
			[local]: SCRIPT,
			[localMeta]: meta(false),
		});
		const find = () => ws.definitions(HOST, host, host.indexOf("c/local"));
		expect(find()).toEqual([{ file: local, offset: 0, length: 0 }]);

		// The flag is about another namespace: without metadata it still resolves.
		ws.remove(localMeta);
		expect(find()).toEqual([{ file: local, offset: 0, length: 0 }]);
	});
});
