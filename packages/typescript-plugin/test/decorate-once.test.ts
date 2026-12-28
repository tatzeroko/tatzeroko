import * as ts from "typescript";
import { describe, expect, it } from "vitest";

// The built plugin, as tsserver loads it.
const init = require("../dist/index.js");

describe("a project that tsserver reloads", () => {
	// tsserver calls `create` again with the same language service whenever the
	// module names change, which unsaved Apex edits can do while typing.
	it("decorates its language service once", () => {
		const host = {
			getCompilationSettings: () => ({}),
			getScriptFileNames: () => [],
			getScriptVersion: () => "0",
			getScriptSnapshot: () => undefined,
			getCurrentDirectory: () => "/",
			getDefaultLibFileName: () => "lib.d.ts",
			fileExists: () => false,
			readFile: () => undefined,
		} satisfies ts.LanguageServiceHost;
		const languageService = ts.createLanguageService(host);
		const plugin = init({ typescript: ts });
		const info = {
			languageService,
			languageServiceHost: host,
			serverHost: {
				fileExists: host.fileExists,
				readFile: host.readFile,
				directoryExists: () => false,
				watchFile: () => ({ close: () => {} }),
			},
			project: { projectService: {} },
			config: {},
		} as never;

		plugin.create(info);
		const decorated = languageService.getDefinitionAtPosition;
		plugin.create(info);
		expect(languageService.getDefinitionAtPosition).toBe(decorated);

		// A plugin loaded earlier may hand over a new proxy each time; it
		// delegates to the service decorated before.
		const proxy = { ...languageService };
		plugin.create({ ...(info as object), languageService: proxy } as never);
		expect(proxy.getDefinitionAtPosition).toBe(decorated);
	});
});
