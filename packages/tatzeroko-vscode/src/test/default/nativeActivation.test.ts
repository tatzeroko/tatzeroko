// N1 and N2 of docs/native-typescript.md, without TypeScript 7: the settings
// are real, and the preview extension is stood in for.
import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	activateNativeTypeScript,
	describeTypeScriptMode,
	usesNativeTypeScript,
} from "../../native-typescript/index";

const GLOBAL = vscode.ConfigurationTarget.Global;

/** Sets the current and the deprecated setting; undefined removes one. */
const choose = async (current?: boolean, deprecated?: boolean) => {
	await vscode.workspace
		.getConfiguration("js/ts")
		.update("experimental.useTsgo", current, GLOBAL);
	await vscode.workspace
		.getConfiguration("typescript")
		.update("experimental.useTsgo", deprecated, GLOBAL);
};

const api = { registerLspMiddleware: () => new vscode.Disposable(() => {}) };

/** A preview extension whose activation gives `activation`, counting calls. */
const preview = (activation: () => Promise<unknown>) => {
	const stub = {
		calls: 0,
		activate: () => {
			stub.calls++;
			return activation();
		},
	};
	return stub;
};

suite("TypeScript 7 activation fallbacks", () => {
	suiteTeardown(async () => {
		await choose(undefined, undefined);
	});

	test("N1: the deprecated setting counts only while the current one has no value", async () => {
		await choose(undefined, undefined);
		assert.strictEqual(usesNativeTypeScript(), false);
		await choose(undefined, true);
		assert.strictEqual(usesNativeTypeScript(), true);
		await choose(false, true);
		assert.strictEqual(usesNativeTypeScript(), false);
		await choose(true, false);
		assert.strictEqual(usesNativeTypeScript(), true);
	});

	// VS Code does not write this setting for a language, so the configuration
	// that has such a value is stood in for.
	test("N1: a value of the current setting for one language also counts", () => {
		const configurationOf = (values: object) => (section: string) =>
			({
				inspect: () => values,
				get: () => section === "typescript",
			}) as unknown as vscode.WorkspaceConfiguration;

		assert.strictEqual(usesNativeTypeScript(configurationOf({})), true);
		for (const values of [
			{ globalLanguageValue: false },
			{ workspaceLanguageValue: false },
			{ workspaceFolderLanguageValue: false },
			{ languageIds: ["javascript"] },
		]) {
			assert.strictEqual(
				usesNativeTypeScript(configurationOf(values)),
				false,
				JSON.stringify(values),
			);
		}
	});

	test("N2: with the setting off the preview is not activated", async () => {
		await choose(false);
		const stub = preview(async () => api);
		assert.strictEqual(await activateNativeTypeScript(stub), undefined);
		assert.strictEqual(stub.calls, 0);
	});

	test("N2: only an API that can register middleware is used", async () => {
		await choose(true);
		assert.strictEqual(
			await activateNativeTypeScript(preview(async () => api)),
			api,
		);
		for (const without of [undefined, {}, { registerLspMiddleware: true }]) {
			assert.strictEqual(
				await activateNativeTypeScript(preview(async () => without)),
				undefined,
			);
		}
	});

	test("N2: no preview, a failed activation and one that never ends fall back", async () => {
		await choose(true);
		// The suite has no preview installed, so the default finds none.
		assert.strictEqual(await activateNativeTypeScript(), undefined);
		assert.strictEqual(
			await activateNativeTypeScript(
				preview(async () => {
					throw new Error("activation failed");
				}),
			),
			undefined,
		);
		assert.strictEqual(
			await activateNativeTypeScript(
				preview(() => new Promise(() => {})),
				50,
			),
			undefined,
		);
		assert.match(
			describeTypeScriptMode(undefined, true),
			/TypeScript 7 without its API: Tatzeroko answers navigation in scripts itself/,
		);
	});
});
