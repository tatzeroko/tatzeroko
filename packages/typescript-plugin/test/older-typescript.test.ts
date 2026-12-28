import type * as ts from "typescript/lib/tsserverlibrary";
import { describe, expect, it } from "vitest";
import { decorateVirtualResults } from "../src/virtual-results";

describe("on an older TypeScript", () => {
	// An editor may load the plugin into a workspace's own TypeScript, and
	// `getPasteEdits` arrived in 5.7.
	it("loads where the language service has no paste edits", () => {
		const service = new Proxy({} as Record<string, unknown>, {
			get: (target, name: string) => {
				if (name === "getPasteEdits") {
					return undefined;
				}
				target[name] ??= () => [];
				return target[name];
			},
		}) as unknown as ts.LanguageService;

		expect(() => decorateVirtualResults(service)).not.toThrow();
	});
});
