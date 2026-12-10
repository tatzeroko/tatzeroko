import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompletionItem } from "vscode-languageserver/node";
import { isApexCompletionCoveredBySalesforce } from "../src/routing";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const USE =
	"public class Use {\n\tvoid m(Decimal floor) {\n\t\tList<Order__c> r = [SELECT Id FROM Order__c WHERE Total__c > :fl];\n\t\tOrder__c o = new Order__c(To);\n\t}\n}";

describe("which Apex completions Salesforce's server gives", () => {
	it("gives none in SOQL or SObject constructors, and Apex in its own project", () => {
		for (const context of [
			"soql-object",
			"soql-field",
			"constructor-field",
		] as const) {
			expect(isApexCompletionCoveredBySalesforce(context, true)).toBe(false);
		}
		for (const context of [
			"bind",
			"apex-member",
			"apex-name",
			"apex-type",
		] as const) {
			expect(isApexCompletionCoveredBySalesforce(context, true)).toBe(true);
			expect(isApexCompletionCoveredBySalesforce(context, false)).toBe(false);
		}
	});
});

// Apex completion over the protocol, as a client asks for it.
describe("Apex completion over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const use = () => path.join(base, "src/classes/Use.cls");
	const uri = () => pathToFileURL(use()).href;

	const start = async (initializationOptions: Record<string, unknown> = {}) => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			initializationOptions,
		});
		const end = Date.now() + INDEX_MS;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 1) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		await session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri: uri(), languageId: "apex", version: 1, text: USE },
		});
	};
	/** Labels completed after `needle` in the document. */
	const labelsAfter = async (needle: string) => {
		const offset = USE.indexOf(needle) + needle.length;
		const before = USE.slice(0, offset).split("\n");
		const items = await session.client.sendRequest<CompletionItem[] | null>(
			"textDocument/completion",
			{
				textDocument: { uri: uri() },
				position: {
					line: before.length - 1,
					character: before[before.length - 1].length,
				},
			},
		);
		return items?.map(({ label }) => label) ?? null;
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-ac-")));
		const objects = path.join(base, "src/objects/Order__c");
		fs.mkdirSync(path.join(objects, "fields"), { recursive: true });
		fs.mkdirSync(path.join(base, "src/classes"), { recursive: true });
		fs.writeFileSync(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(
			path.join(objects, "Order__c.object-meta.xml"),
			"<CustomObject/>",
		);
		fs.writeFileSync(
			path.join(objects, "fields/Total__c.field-meta.xml"),
			"<CustomField><fullName>Total__c</fullName><type>Currency</type></CustomField>",
		);
		fs.writeFileSync(use(), USE);
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("completes SOQL objects and fields and constructor fields, with kinds and ranges", async () => {
		await start();
		expect(await labelsAfter("FROM ")).toEqual(["Order__c"]);
		expect(await labelsAfter("WHERE ")).toEqual(["Total__c"]);
		expect(await labelsAfter("new Order__c(To")).toEqual(["Total__c"]);
		const offset = USE.indexOf("new Order__c(To") + "new Order__c(To".length;
		const line = USE.slice(0, offset).split("\n");
		const [item] =
			(await session.client.sendRequest<CompletionItem[] | null>(
				"textDocument/completion",
				{
					textDocument: { uri: uri() },
					position: {
						line: line.length - 1,
						character: line[line.length - 1].length,
					},
				},
			)) ?? [];
		expect(item).toMatchObject({
			kind: 5,
			detail: "Currency",
			textEdit: {
				newText: "Total__c",
				range: {
					start: { line: 3, character: line[line.length - 1].length - 2 },
					end: { line: 3, character: line[line.length - 1].length },
				},
			},
		});
	});

	it("leaves variables in binds to Salesforce in its project under auto", async () => {
		await start({ salesforceApex: "present" });
		expect(await labelsAfter(":fl")).toBeNull();
		await session.client.sendNotification("tatzeroko/settings", {
			apexCompletion: "always",
			salesforceApex: "present",
		});
		expect(await labelsAfter(":fl")).toContain("floor");
		await session.client.sendNotification("tatzeroko/settings", {
			apexCompletion: "auto",
			salesforceApex: "absent",
		});
		expect(await labelsAfter(":fl")).toContain("floor");
	});

	it("answers nothing when off", async () => {
		await start({ apexCompletion: "off" });
		expect(await labelsAfter("FROM ")).toBeNull();
		expect(await labelsAfter(":fl")).toBeNull();
	});
});

// Apex members and names: under auto, left to Salesforce's server in the
// project it reads (the first folder's root) and answered elsewhere.
describe("Apex member completion and the project Salesforce reads", () => {
	let base: string;
	let second: string;
	let session: ProtocolSession;
	const CLASS = (name: string) =>
		`public class ${name} {\n\tInteger count;\n\tvoid run() {\n\t\tthis.\n\t}\n}`;
	const files = () => ({
		root: path.join(base, "src/classes/Root.cls"),
		nested: path.join(base, "sub/src/classes/Nested.cls"),
		other: path.join(second, "src/classes/Other.cls"),
	});

	const project = (folder: string, file: string, name: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			path.join(folder, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(file, CLASS(name));
	};

	const start = async (initializationOptions: Record<string, unknown>) => {
		session = await startProtocolSession({
			workspaceFolders: [
				{ uri: pathToFileURL(base).href, name: "w" },
				{ uri: pathToFileURL(second).href, name: "v" },
			],
			initializationOptions,
		});
		const end = Date.now() + INDEX_MS;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 3) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	/** Labels after `this.` in a file, opened as it is on disk. */
	const membersIn = async (file: string) => {
		const uri = pathToFileURL(file).href;
		const text = fs.readFileSync(file, "utf8");
		await session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId: "apex", version: 1, text },
		});
		const items = await session.client.sendRequest<CompletionItem[] | null>(
			"textDocument/completion",
			{ textDocument: { uri }, position: { line: 3, character: 7 } },
		);
		return items?.map(({ label }) => label) ?? null;
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-am-")));
		second = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-am2-")));
		const { root, nested, other } = files();
		project(base, root, "Root");
		project(path.join(base, "sub"), nested, "Nested");
		project(second, other, "Other");
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
		fs.rmSync(second, { recursive: true, force: true });
	});

	it("answers in nested projects and other folders only, beside Salesforce under auto", async () => {
		await start({ salesforceApex: "present" });
		const { root, nested, other } = files();
		expect(await membersIn(root)).toBeNull();
		expect(await membersIn(nested)).toEqual(["count", "run"]);
		expect(await membersIn(other)).toEqual(["count", "run"]);
	});

	it("answers everywhere without Salesforce's extension or when always", async () => {
		await start({ salesforceApex: "absent" });
		expect(await membersIn(files().root)).toEqual(["count", "run"]);
		await session.client.sendNotification("tatzeroko/settings", {
			apexCompletion: "always",
			salesforceApex: "present",
		});
		expect(await membersIn(files().root)).toEqual(["count", "run"]);
		await session.client.sendNotification("tatzeroko/settings", {
			apexCompletion: "off",
			salesforceApex: "absent",
		});
		expect(await membersIn(files().nested)).toBeNull();
	});
});
