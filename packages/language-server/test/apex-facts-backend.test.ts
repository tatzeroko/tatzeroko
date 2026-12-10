import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadApexFactsBackend } from "../src/apex-facts-backend";

describe("loadApexFactsBackend", () => {
	it("gives no backend for TypeScript, which core runs itself", () => {
		expect(loadApexFactsBackend("typescript")).toBeUndefined();
	});

	it.each([
		"native",
		"wasm",
	] as const)("gives a %s build it cannot load as one that says why on every call", (kind) => {
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "tz artifacts "));
		try {
			const backend = loadApexFactsBackend(kind, empty);
			expect(backend?.name).toBe(kind);
			for (let call = 0; call < 2; call++) {
				expect(() => backend?.extract(["class A {}"])).toThrow(
					/^cannot load: /,
				);
			}
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});
});
