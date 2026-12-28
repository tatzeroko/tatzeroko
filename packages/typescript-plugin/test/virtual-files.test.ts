import { describe, expect, it } from "vitest";
import { createVirtualFiles } from "../src/virtual-files";

describe("virtual files", () => {
	it("finds a file's project whichever case its drive letter has", () => {
		for (const [root, file] of [
			["c:/w", "C:\\w\\lwc\\a.js"],
			["C:/w", "c:/w/lwc/a.js"],
		]) {
			const virtual = createVirtualFiles();
			virtual.replace([{ root, modules: { "c/a": "a.d.ts" }, files: {} }]);
			expect(virtual.resolveModule("c/a", file)).toBe("a.d.ts");
		}
	});
});
