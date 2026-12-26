import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

const apex = (name: string, body: string) =>
	`public class ${name} {\n\t${body}\n}\n`;

const UTIL = "app/classes/Util.cls";
const FILES: Record<string, string> = {
	"sfdx-project.json": '{"packageDirectories":[{"path":"app"}]}',
	[UTIL]: apex(
		"Util",
		"public Util() {}\n\tpublic Util(Case__c x) {}\n\tpublic static void one(Case__c x) {}",
	),
	"app/objects/Case__c/Case__c.object-meta.xml": "<CustomObject/>",
	"app/classes/Call.cls": apex(
		"Call",
		"void f() { Util.one([SELECT Id FROM Case__c]); }",
	),
	"app/classes/Construct.cls": apex(
		"Construct",
		"void f() { new Util([SELECT Id FROM Case__c LIMIT 1]); }",
	),
};

describe("an inline query passed as one record", () => {
	let base: string;
	let service: WorkspaceService;
	const at = (file: string) => path.join(base, file);
	const definitionsAt = (file: string, needle: string) =>
		service
			.definitions(at(file), FILES[file], FILES[file].indexOf(needle) + 1)
			.map(({ file: target, offset }) => [path.basename(target), offset]);

	beforeAll(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz arg ")));
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [base],
			onTypings: () => {},
		});
		await service.initialize();
	});
	afterAll(async () => {
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("goes to the method", () => {
		expect(definitionsAt("app/classes/Call.cls", "one")).toEqual([
			["Util.cls", FILES[UTIL].indexOf("one(")],
		]);
	});

	it("lists the call among the method's references", async () => {
		const found = await service.references(
			at(UTIL),
			FILES[UTIL],
			FILES[UTIL].indexOf("one(") + 1,
		);

		expect(found.map(({ file }) => path.basename(file))).toContain("Call.cls");
	});

	it("shows the constructor that takes the record as the one being called", () => {
		const file = "app/classes/Construct.cls";
		const help = service.signatureHelp(
			at(file),
			FILES[file],
			FILES[file].indexOf("]") + 1,
		);

		expect(help?.signatures[help.activeSignature ?? 0]?.label).toContain(
			"Case__c",
		);
	});
});
