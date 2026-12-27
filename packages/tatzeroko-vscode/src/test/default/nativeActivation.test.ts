// N1 and N2 of docs/native-typescript.md, without TypeScript 7. The settings
// and the preview extension are stood in for: VS Code before TypeScript 7
// registers neither setting, so it cannot write them. The `native` suite
// switches the real ones.
import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	activateNativeTypeScript,
	describeTypeScriptMode,
	usesNativeTypeScript,
} from "../../native-typescript/index";

/** A configuration with the current and the deprecated setting at these values. */
const configured = (current?: boolean, deprecated?: boolean) => {
	const settings: Record<string, boolean | undefined> = {
		"js/ts.experimental.useTsgo": current,
		"typescript.experimental.useTsgo": deprecated,
	};
	return (section: string) =>
		({
			inspect: (key: string) => ({
				globalValue: settings[`${section}.${key}`],
			}),
			get: (key: string, fallback: boolean) =>
				settings[`${section}.${key}`] ?? fallback,
		}) as unknown as vscode.WorkspaceConfiguration;
};

/** Activation with the current setting at `current`. */
const activate = (
	current: boolean,
	extension?: Parameters<typeof activateNativeTypeScript>[0],
	timeoutMs?: number,
) =>
	activateNativeTypeScript(
		extension,
		timeoutMs,
		configured(current, undefined),
	);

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
	test("N1: the deprecated setting counts only while the current one has no value", () => {
		// The editor's own configuration, in the suite's empty profile.
		assert.strictEqual(usesNativeTypeScript(), false);
		for (const [current, deprecated, expected] of [
			[undefined, undefined, false],
			[undefined, true, true],
			[false, true, false],
			[true, false, true],
		] as const) {
			assert.strictEqual(
				usesNativeTypeScript(configured(current, deprecated)),
				expected,
				`current ${current}, deprecated ${deprecated}`,
			);
		}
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
		const stub = preview(async () => api);
		assert.strictEqual(await activate(false, stub), undefined);
		assert.strictEqual(stub.calls, 0);
	});

	test("N2: only an API that can register middleware is used", async () => {
		assert.strictEqual(
			await activate(
				true,
				preview(async () => api),
			),
			api,
		);
		for (const without of [undefined, {}, { registerLspMiddleware: true }]) {
			assert.strictEqual(
				await activate(
					true,
					preview(async () => without),
				),
				undefined,
			);
		}
	});

	test("N2: no preview, a failed activation and one that never ends fall back", async () => {
		// The suite has no preview installed, so the default finds none.
		assert.strictEqual(await activate(true), undefined);
		assert.strictEqual(
			await activate(
				true,
				preview(async () => {
					throw new Error("activation failed");
				}),
			),
			undefined,
		);
		assert.strictEqual(
			await activate(
				true,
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
