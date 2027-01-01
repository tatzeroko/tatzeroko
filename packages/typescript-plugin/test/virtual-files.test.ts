import { describe, expect, it } from "vitest";
import { createVirtualFiles } from "../src/virtual-files";

describe("virtual files", () => {
	it("does not invalidate module resolution when mapping entries only reorder", () => {
		const virtual = createVirtualFiles();
		const modules = { "c/a": "a.d.ts", "c/b": "b.d.ts" };
		virtual.replace([{ root: "/w", modules, files: {} }]);

		const changes = virtual.replace([
			{ root: "/w", modules: { "c/b": "b.d.ts", "c/a": "a.d.ts" }, files: {} },
		]);

		expect(changes.haveModulesChanged).toBe(false);
	});

	it("finds a file's project whichever case a Windows path has", () => {
		for (const [root, file] of [
			["c:/w", "C:\\w\\lwc\\a.js"],
			["C:/w", "c:/w/lwc/a.js"],
			["c:/Work/App", "C:\\work\\APP\\lwc\\a.js"],
			["//Server/Share/App", "\\\\server\\share\\app\\lwc\\a.js"],
		]) {
			const virtual = createVirtualFiles();
			virtual.replace([{ root, modules: { "c/a": "a.d.ts" }, files: {} }]);
			expect(virtual.resolveModule("c/a", file)).toBe("a.d.ts");
		}
	});

	it("keeps the case of other paths, and prefers the nested project", () => {
		const virtual = createVirtualFiles();
		virtual.replace([
			{ root: "/w/App", modules: { "c/a": "outer.d.ts" }, files: {} },
			{ root: "c:/w", modules: { "c/a": "drive.d.ts" }, files: {} },
			{ root: "c:/W/Nested", modules: { "c/a": "nested.d.ts" }, files: {} },
		]);
		expect(virtual.resolveModule("c/a", "/w/app/lwc/a.js")).toBeUndefined();
		expect(virtual.resolveModule("c/a", "C:/w/nested/a.js")).toBe(
			"nested.d.ts",
		);
		expect(virtual.resolveModule("c/a", "c:/wider/a.js")).toBeUndefined();
	});
});
