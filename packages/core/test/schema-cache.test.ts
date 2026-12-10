import { describe, expect, it } from "vitest";
import {
	aliasPath,
	type DescribedObject,
	id15,
	parseAliasBinding,
	parseSchemaGeneration,
	parseSchemaPointer,
	type SchemaPointer,
	schemaGenerationPath,
	schemaPointerPath,
	serializeAliasBinding,
	serializeSchemaGeneration,
	serializeSchemaPointer,
} from "../src/metadata/schema-cache";

// The cache files of org schema snapshots: what a sync writes, what the
// server accepts, and what it refuses.

const IDENTITY = { orgId: "00DSIM000000001", userId: "005SIM000000001" };
const FILE = `/cache/${schemaGenerationPath(IDENTITY, 2)}`;

const OBJECTS: DescribedObject[] = [
	{
		name: "Order__c",
		fields: [
			{ name: "Id", type: "id" },
			{ name: "Total__c", type: "double" },
			{
				name: "Widget__c",
				type: "reference",
				referenceTo: ["Widget__c"],
				relationshipName: "Widget__r",
			},
		],
	},
	{
		name: "Widget__c",
		fields: [{ name: "Name", type: "string" }],
		childRelationships: [
			{ name: "Orders__r", childObject: "Order__c", field: "Widget__c" },
		],
	},
];

const POINTER: SchemaPointer = {
	...IDENTITY,
	generation: 2,
	digest: `sha256:${"a".repeat(64)}`,
	capturedAt: "2026-12-08T02:00:00Z",
	isComplete: false,
	missingObjects: ["Hidden__c"],
	lastError: "rate",
};

const generation = () =>
	serializeSchemaGeneration(IDENTITY, "2026-12-08T01:00:00Z", OBJECTS);

describe("schema cache: generations", () => {
	it("reads what it writes, each field at its own entry", () => {
		const text = generation();
		const { value, problem } = parseSchemaGeneration(text, FILE, POINTER);
		expect(problem).toBeUndefined();
		expect(value?.objects.map(({ name }) => name)).toEqual([
			"Order__c",
			"Widget__c",
		]);
		for (const object of value?.objects ?? []) {
			for (const field of object.fields) {
				expect(text.slice(field.offset)).toMatch(
					new RegExp(`^\\{"name":"${field.name}","type":`),
				);
				const line = text.split("\n")[field.position.line];
				expect(line.slice(field.position.column)).toMatch(
					new RegExp(`^\\{"name":"${field.name}"`),
				);
			}
		}
		expect(value?.objects[1].childRelationships).toEqual(
			OBJECTS[1].childRelationships,
		);
	});

	it("takes the origin from the pointer: its capture, status, file and generation", () => {
		const { value } = parseSchemaGeneration(generation(), FILE, POINTER);
		expect(value?.origin).toEqual({
			...IDENTITY,
			capturedAt: "2026-12-08T02:00:00Z",
			isComplete: false,
			missingObjects: ["Hidden__c"],
			lastError: "rate",
			file: FILE,
			generation: POINTER.generation,
		});
	});

	it("refuses another org's or user's data under this identity", () => {
		const other = serializeSchemaGeneration(
			{ ...IDENTITY, userId: "005SIM000000002" },
			"2026-12-08T01:00:00Z",
			OBJECTS,
		);
		expect(parseSchemaGeneration(other, FILE, POINTER).problem?.kind).toBe(
			"identity",
		);
	});

	it("refuses other formats, damage and layouts it cannot locate", () => {
		const text = generation();
		const cases: Array<[string, string]> = [
			[text.replace('"format":1', '"format":2'), "incompatible"],
			[text.slice(0, text.length / 2), "corrupt"],
			["[]", "corrupt"],
			[JSON.stringify(JSON.parse(text), null, 2), "corrupt"],
			[text.replace('"type":"double"', '"type":"dou ble"'), "corrupt"],
			[text.replace('"Total__c"', '"../Total__c"'), "corrupt"],
		];
		for (const [damaged, kind] of cases) {
			expect(parseSchemaGeneration(damaged, FILE, POINTER).problem?.kind).toBe(
				kind,
			);
		}
	});
});

describe("schema cache: pointers and aliases", () => {
	it("reads a pointer back, for its own org and user only", () => {
		const text = serializeSchemaPointer(POINTER);
		expect(parseSchemaPointer(text, IDENTITY).value).toEqual(POINTER);
		expect(
			parseSchemaPointer(text, { ...IDENTITY, orgId: "00DSIM000000002" })
				.problem?.kind,
		).toBe("identity");
	});

	it("refuses a malformed pointer", () => {
		for (const change of [
			{ generation: 0 },
			{ generation: 1.5 },
			{ digest: "md5:abc" },
			{ isComplete: "yes" },
			{ missingObjects: ["a b"] },
		]) {
			const text = serializeSchemaPointer({
				...POINTER,
				...change,
			} as SchemaPointer);
			expect(parseSchemaPointer(text, IDENTITY).problem?.kind).toBe("corrupt");
		}
	});

	it("keeps org and user IDs at 15 characters, and refuses others", () => {
		expect(id15("00DSIM000000001AAA")).toBe("00DSIM000000001");
		expect(id15("00DSIM00000000")).toBeUndefined();
		expect(id15("00D../000000001")).toBeUndefined();
		expect(schemaPointerPath(IDENTITY)).toBe(
			"orgs/00DSIM000000001/005SIM000000001/schema/current.json",
		);
	});

	it("records what an alias meant when bound, and nothing else", () => {
		const binding = {
			alias: "Dev",
			...IDENTITY,
			resolvedAt: "2026-12-11T08:00:00Z",
		};
		const text = serializeAliasBinding(binding);
		expect(parseAliasBinding(text, "dev").value).toEqual(binding);
		expect(parseAliasBinding(text, "prod").problem?.kind).toBe("identity");
		expect(text).not.toMatch(/token|secret|password|instanceUrl/i);
	});

	it("names alias files only for aliases it can hold", () => {
		expect(aliasPath("Dev.Org@x-1")).toBe("aliases/dev.org@x-1.json");
		expect(aliasPath("../escape")).toBeUndefined();
		expect(aliasPath("a/b")).toBeUndefined();
		expect(aliasPath("")).toBeUndefined();
	});
});
