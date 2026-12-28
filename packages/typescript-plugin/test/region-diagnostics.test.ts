import type * as ts from "typescript/lib/tsserverlibrary";
import { describe, expect, it } from "vitest";
import { decorateVirtualResults } from "../src/virtual-results";

describe("diagnostics of a region of a large file", () => {
	// tsserver sends these apart from the whole file's, from TypeScript 5.6.
	it("drop the notes that point into a virtual file", () => {
		const note = (fileName: string) => ({ file: { fileName } });
		const diagnostic = {
			relatedInformation: [
				note("/w/.tatzeroko-virtual/apex/Ctl.find.d.ts"),
				note("/w/lwc/main/main.js"),
			],
		};
		const service = new Proxy({} as Record<string, unknown>, {
			get: (target, name: string) => {
				target[name] ??=
					name === "getRegionSemanticDiagnostics"
						? () => ({ diagnostics: [diagnostic], spans: [] })
						: () => [];
				return target[name];
			},
		}) as unknown as ts.LanguageService & {
			getRegionSemanticDiagnostics: () => {
				diagnostics: (typeof diagnostic)[];
			};
		};

		decorateVirtualResults(service);

		expect(
			service.getRegionSemanticDiagnostics().diagnostics[0].relatedInformation,
		).toEqual([note("/w/lwc/main/main.js")]);
	});
});
