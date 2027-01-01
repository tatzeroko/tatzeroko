import { describe, expect, it } from "vitest";
import { LinkIndex } from "../src/metadata/link-index";

describe("LinkIndex", () => {
	it("replaces and removes a file without leaving stale uses", () => {
		const index = new LinkIndex();
		const path = "/w/permissionsets/P.permissionset-meta.xml";

		index.update(
			path,
			"<PermissionSet><classAccesses><apexClass>First</apexClass></classAccesses></PermissionSet>",
		);
		expect(index.usesOf("class:first")).toHaveLength(1);

		index.update(
			path,
			"<PermissionSet><classAccesses><apexClass>Second</apexClass></classAccesses></PermissionSet>",
		);
		expect(index.usesOf("class:first")).toEqual([]);
		expect(index.usesOf("class:second")).toHaveLength(1);

		expect(index.remove(path)).toBe(true);
		expect(index.size).toBe(0);
		expect(index.usesOf("class:second")).toEqual([]);
		expect(index.remove(path)).toBe(false);
	});
});
