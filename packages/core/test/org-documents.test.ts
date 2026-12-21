import { describe, expect, it } from "vitest";
import {
	orgObjectUri,
	parseOrgDocumentUri,
	renderSnapshotObject,
} from "../src/metadata/org-documents";
import type {
	SnapshotObject,
	SnapshotOrigin,
} from "../src/metadata/sobject-index";

const ORIGIN: SnapshotOrigin = {
	orgId: "00DSIM000000001",
	userId: "005SIM000000001",
	capturedAt: "2026-12-08T02:00:00Z",
	isComplete: true,
	missingObjects: [],
	file: "/cache/orgs/00DSIM000000001/005SIM000000001/schema/gen-7/data.json",
	generation: 7,
};

const at = { offset: 0, position: { line: 0, column: 0 } };

const ORDER: SnapshotObject = {
	name: "Order__c",
	fields: [
		{ name: "Id", type: "id", ...at },
		{
			name: "Account__c",
			type: "reference",
			referenceTo: ["Account"],
			relationshipName: "Account__r",
			...at,
		},
		{
			name: "What__c",
			type: "reference",
			referenceTo: ["Account", "Contact"],
			relationshipName: "What__r",
			...at,
		},
	],
	childRelationships: [
		{ name: "Lines__r", childObject: "Line__c", field: "Order__c" },
	],
};

describe("org document URIs", () => {
	it("name the org, user, generation and object, and parse back", () => {
		const uri = orgObjectUri(ORIGIN, "Order__c");
		expect(uri).toBe(
			"tatzeroko-org:/00DSIM000000001/005SIM000000001/7/Order__c",
		);
		expect(parseOrgDocumentUri(uri)).toEqual({
			orgId: "00DSIM000000001",
			userId: "005SIM000000001",
			generation: 7,
			object: "Order__c",
		});
	});

	it("refuse anything else", () => {
		for (const uri of [
			"file:///Order__c",
			"tatzeroko-org:/00DSIM000000001/005SIM000000001/7",
			"tatzeroko-org:/00DSIM000000001/005SIM000000001/x/Order__c",
			"tatzeroko-org:/00DSIM00000000/005SIM000000001/7/Order__c",
			"tatzeroko-org:/00DSIM000000001/005SIM000000001/7/../Order__c",
			"tatzeroko-org:/00DSIM000000001/005SIM000000001/7/Order__c?x",
		]) {
			expect(parseOrgDocumentUri(uri), uri).toBeUndefined();
		}
	});
});

describe("org object documents", () => {
	it("render the same text for the same object and origin", () => {
		expect(renderSnapshotObject(ORDER, ORIGIN)).toEqual(
			renderSnapshotObject(ORDER, ORIGIN),
		);
	});

	it("say where they came from, then list fields and child relationships", () => {
		expect(renderSnapshotObject(ORDER, ORIGIN).text).toBe(
			[
				"// Order__c, from Tatzeroko's org schema snapshot. Read-only.",
				"// Org 00DSIM000000001, user 005SIM000000001, generation 7.",
				"// Fields are those this user could see; a project's own metadata comes first.",
				"",
				"Order__c",
				"\tId: id",
				"\tAccount__c: reference to Account, relationship Account__r",
				"\tWhat__c: reference to Account or Contact, relationship What__r",
				"Child relationships",
				"\tLines__r: Line__c.Order__c",
				"",
			].join("\n"),
		);
	});

	it("locate each field's name, by offset and by position", () => {
		const { text, fields } = renderSnapshotObject(ORDER, ORIGIN);
		const lines = text.split("\n");
		expect(fields).toHaveLength(ORDER.fields.length);
		for (const [index, { name }] of ORDER.fields.entries()) {
			const { offset, position } = fields[index];
			expect(text.slice(offset, offset + name.length)).toBe(name);
			expect(lines[position.line].slice(position.column)).toMatch(
				new RegExp(`^${name}:`),
			);
		}
	});

	it("do not change with the pointer's status, which a sync rewrites", () => {
		expect(
			renderSnapshotObject(ORDER, {
				...ORIGIN,
				...{
					capturedAt: "2026-12-09T02:00:00Z",
					isComplete: false,
					missingObjects: ["Hidden__c"],
					lastError: "network",
				},
			}),
		).toEqual(renderSnapshotObject(ORDER, ORIGIN));
	});
});
