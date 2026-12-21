import { describe, expect, it } from "vitest";
import { parseProject, WorkspaceModel } from "../../../core/src";
import { createWorkspace } from "./host";

// An object whose describe file is the only thing a project knows it from:
// Salesforce's extension writes standard objects' describes, and a project
// may have no metadata of its own for them. Its fields answer from there, so
// its name after FROM must too.
const D = "/w/.sfdx/tools/sobjects";
const WIDGET = `${D}/customObjects/Widget__c.cls`;
const ACCOUNT = `${D}/standardObjects/Account.cls`;
const OPPORTUNITY = "/w/app/objects/Opportunity/Opportunity.object-meta.xml";

const files: Record<string, string> = {
	[WIDGET]: `global class Widget__c {
    global Id Id;
    global String Name;
}`,
	[ACCOUNT]: `global class Account {
    global Id Id;
    global String Name;
}`,
	// The control: an object the project declares in source, with no describe.
	[OPPORTUNITY]: `<CustomObject>
    <fullName>Opportunity</fullName>
    <fields>
        <fullName>Name</fullName>
        <type>Text</type>
    </fields>
</CustomObject>`,
	"/w/app/classes/Q.cls": `public class Q {
	void q() {
		List<Widget__c> widgets = [SELECT Id, Name FROM Widget__c];
		List<Account> accounts = [SELECT Id, Name FROM Account];
		List<Opportunity> opportunities = [SELECT Id, Name FROM Opportunity];
	}
}`,
};

const ws = createWorkspace();
ws.setModel(
	new WorkspaceModel([
		parseProject(
			"/w/sfdx-project.json",
			'{"packageDirectories":[{"path":"app"}]}',
		),
	]),
);
for (const [file, text] of Object.entries(files)) ws.update(file, text);

const Q = "/w/app/classes/Q.cls";
const text = files[Q];

/** The definitions of `token` written after `before` in the fixture query. */
const define = (before: string, token: string) => {
	const at = text.indexOf(before + token);
	if (at < 0) {
		throw new Error(before + token);
	}
	return ws
		.definitions(Q, text, at + before.length + 1)
		.map(({ file, offset, length }) => ({
			file,
			text: files[file].slice(offset, offset + length),
		}));
};

/** The completion items with `prefix` typed just before `token`. */
const complete = (prefix: string, token: string) => {
	const at = text.indexOf(prefix + token);
	if (at < 0) {
		throw new Error(prefix + token);
	}
	const offset = at + prefix.length;
	return ws.apexCompletion(Q, text, offset);
};

describe("an object known only from its describe file", () => {
	it("defines the name after FROM from that describe file", () => {
		expect(define("FROM ", "Widget__c")).toEqual([
			{ file: WIDGET, text: "Widget__c" },
		]);
	});

	it("hovers the name after FROM", () => {
		const at = text.indexOf("FROM Widget__c") + "FROM ".length + 1;
		expect(ws.apexHover(Q, text, at)).toBe("`Widget__c`: object");
	});

	it("defines and hovers a standard object from its describe file", () => {
		expect(define("FROM ", "Account")).toEqual([
			{ file: ACCOUNT, text: "Account" },
		]);
		const at = text.indexOf("FROM Account") + "FROM ".length + 1;
		expect(ws.apexHover(Q, text, at)).toBe("`Account`: object");
	});

	it("completes the name after FROM", () => {
		const completion = complete("FROM W", "idget__c");
		expect(completion?.items.map(({ label }) => label)).toContain("Widget__c");
	});
});

describe("an object declared in source", () => {
	it("still defines the name after FROM from its metadata file", () => {
		expect(define("FROM ", "Opportunity")).toEqual([
			{ file: OPPORTUNITY, text: "" },
		]);
	});

	it("still completes the name after FROM", () => {
		const completion = complete("FROM Opp", "ortunity");
		expect(completion?.items.map(({ label }) => label)).toContain(
			"Opportunity",
		);
	});
});
