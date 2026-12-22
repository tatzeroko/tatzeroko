import { describe, expect, it } from "vitest";
import {
	isStandardObjectName,
	STANDARD_OBJECT_NAMES,
} from "../src/metadata/standard-objects";

describe("the standard object list", () => {
	it("is sorted, unique and made of bare API names", () => {
		const lower = STANDARD_OBJECT_NAMES.map((name) => name.toLowerCase());
		expect(lower).toEqual([...lower].sort());
		expect(new Set(lower).size).toBe(lower.length);
		expect(lower.filter((name) => !/^[a-z]\w*$/.test(name))).toEqual([]);
	});

	it("matches names ignoring case and nothing else", () => {
		expect(isStandardObjectName("Account")).toBe(true);
		expect(isStandardObjectName("opportunityLineItem")).toBe(true);
		expect(isStandardObjectName("Nimbus")).toBe(false);
		expect(isStandardObjectName("Thing__c")).toBe(false);
	});
});
