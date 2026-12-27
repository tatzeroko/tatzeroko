import * as vscode from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import type { TypingsState } from "../typings";
import { correctDiagnostics, documentVersion } from "./diagnostics";
import { createHelperRequests, type HelperRequests } from "./helper-requests";
import { completeModuleNames } from "./modules";

/** The part of the TypeScript 7 extension API used here. It is a preview. */
export type NativeTypeScriptApi = {
	registerLspMiddleware(
		method: string,
		transform: MiddlewareTransform,
	): vscode.Disposable;
};

type MiddlewareTransform = (
	result: unknown,
	context: { readonly params: unknown },
) => unknown;

/** What the server knows about a position in a script. */
type ScriptAnswer = {
	readonly definitions: ReadonlyArray<unknown>;
	readonly signature: string | null;
	/** Shown below the signature: a label's text, what a field is. */
	readonly documentation?: string | null;
	readonly hover: string | null;
} | null;

const NATIVE_EXTENSION_ID = "TypeScriptTeam.native-preview";

/**
 * Longest wait for TypeScript 7's extension to activate. Tatzeroko's own
 * activation waits for it, so one that never activates must not hold up the
 * language server.
 */
const ACTIVATION_TIMEOUT_MS = 10000;

/** The answer that reloads the window from the prompt after a switch. */
const RELOAD_WINDOW = "Reload Window";

/** Matches a hover that fell back to `any`. */
const ANY_TYPE_PATTERN = /\bany\b/;

/** The setting that switches VS Code to TypeScript 7, and its deprecated name. */
const NATIVE_SETTING = "js/ts.experimental.useTsgo";
const DEPRECATED_NATIVE_SETTING = "typescript.experimental.useTsgo";

/**
 * Whether the user has switched VS Code to TypeScript 7. Read at each call,
 * as VS Code's TypeScript extension reads it: the deprecated name counts only
 * while the current one has no value anywhere. `configurationOf` is given by
 * tests only.
 */
export const usesNativeTypeScript = (
	configurationOf = (section: string): vscode.WorkspaceConfiguration =>
		vscode.workspace.getConfiguration(section),
): boolean => {
	const setting = configurationOf("js/ts");
	const values = setting.inspect<boolean>("experimental.useTsgo");
	const hasValue =
		values !== undefined &&
		(values.globalValue !== undefined ||
			values.workspaceValue !== undefined ||
			values.workspaceFolderValue !== undefined ||
			values.globalLanguageValue !== undefined ||
			values.workspaceLanguageValue !== undefined ||
			values.workspaceFolderLanguageValue !== undefined ||
			(values.languageIds?.length ?? 0) > 0);

	return hasValue
		? setting.get<boolean>("experimental.useTsgo", false)
		: configurationOf("typescript").get<boolean>("experimental.useTsgo", false);
};

/** Folder of the TypeScript package inside the TypeScript 7 extension. */
export const findNativeTypeScriptPath = (): string | undefined => {
	const extension = vscode.extensions.getExtension(NATIVE_EXTENSION_ID);
	if (!extension) {
		return undefined;
	}

	return vscode.Uri.joinPath(
		extension.extensionUri,
		"node_modules",
		"typescript",
	).fsPath;
};

/**
 * The API when TypeScript 7 runs and lets its answers be changed; undefined
 * otherwise, including when its extension fails to activate or does not
 * within {@link ACTIVATION_TIMEOUT_MS}. `preview`, `timeoutMs` and
 * `configurationOf` are given by tests only.
 */
export const activateNativeTypeScript = async (
	preview:
		| Pick<vscode.Extension<unknown>, "activate">
		| undefined = vscode.extensions.getExtension(NATIVE_EXTENSION_ID),
	timeoutMs = ACTIVATION_TIMEOUT_MS,
	configurationOf?: Parameters<typeof usesNativeTypeScript>[0],
): Promise<NativeTypeScriptApi | undefined> => {
	if (!usesNativeTypeScript(configurationOf)) {
		return undefined;
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
	});

	try {
		const activation = preview?.activate() as
			| Promise<Partial<NativeTypeScriptApi>>
			| undefined;
		const api = await Promise.race([activation, timeout]);

		return typeof api?.registerLspMiddleware === "function"
			? (api as NativeTypeScriptApi)
			: undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
};

/**
 * How Tatzeroko works with the editor's TypeScript, for the status report:
 * as chosen at activation, when the setting read `wasNativeAtActivation`, and
 * whether the setting has been switched since.
 */
export const describeTypeScriptMode = (
	nativeTypeScript: NativeTypeScriptApi | undefined,
	wasNativeAtActivation: boolean,
): string => {
	const mode = nativeTypeScript
		? "TypeScript 7, with types and answers corrected by Tatzeroko"
		: wasNativeAtActivation
			? "TypeScript 7 without its API: Tatzeroko answers navigation in scripts itself"
			: "TypeScript with the Tatzeroko plugin";
	if (usesNativeTypeScript() === wasNativeAtActivation) {
		return mode;
	}

	const switched = wasNativeAtActivation ? "off" : "on";
	return `${mode} (TypeScript 7 was switched ${switched} since: reload the window to follow it)`;
};

/**
 * Asks for a reload when TypeScript 7 is switched on or off. VS Code switches
 * its TypeScript at once, but Tatzeroko chooses how to work with it only at
 * activation, so until a reload its answers in scripts are missing or wrong.
 */
export const decorateTypeScriptSwitch = (
	wasNativeAtActivation: boolean,
	subscriptions: vscode.Disposable[],
): void => {
	subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(async (event) => {
			const isSettingChanged =
				event.affectsConfiguration(NATIVE_SETTING) ||
				event.affectsConfiguration(DEPRECATED_NATIVE_SETTING);
			if (
				!isSettingChanged ||
				usesNativeTypeScript() === wasNativeAtActivation
			) {
				return;
			}

			const switched = wasNativeAtActivation ? "off" : "on";
			const choice = await vscode.window.showInformationMessage(
				`TypeScript 7 was switched ${switched}. Reload the window for Tatzeroko to follow it in component scripts.`,
				RELOAD_WINDOW,
			);
			if (choice === RELOAD_WINDOW) {
				await vscode.commands.executeCommand("workbench.action.reloadWindow");
			}
		}),
	);
};

/**
 * TypeScript 7 loads no plugins. This corrects its answers about the modules
 * Tatzeroko declares and leaves every other answer exactly as it was. The
 * registrations are added to `subscriptions`; unexpected failures of the
 * server's answers are logged to `output`.
 */
export const decorateNativeTypeScript = (
	api: NativeTypeScriptApi,
	client: LanguageClient,
	typings: TypingsState,
	output: vscode.OutputChannel,
	subscriptions: vscode.Disposable[],
): void => {
	const helpers = createHelperRequests(client, output);
	// A preview may drop a method: that one goes, the others and activation stay.
	const register = (
		method: string,
		transform: MiddlewareTransform,
	): vscode.Disposable[] => {
		try {
			return [api.registerLspMiddleware(method, transform)];
		} catch {
			return [];
		}
	};

	subscriptions.push(
		...register("textDocument/definition", async (result, { params }) => {
			const answer = await requestScriptAnswer(helpers, params);

			return answer && answer.definitions.length > 0
				? answer.definitions
				: result;
		}),
		...register("textDocument/hover", async (result, { params }) =>
			correctHover(result, await requestScriptAnswer(helpers, params)),
		),
		// TypeScript 7 loads no plugin, so module names come from here.
		...register("textDocument/completion", async (result, { params }) =>
			addModuleCompletions(
				result,
				completeModuleNames(params, typings.projects),
			),
		),
		...register("textDocument/diagnostic", (result, { params }) =>
			correctDiagnostics(helpers, typings.projects, result, params),
		),
	);
};

/**
 * The server's answer; null when it cannot answer, for example while it
 * starts, or when the document changed while it answered, as its positions
 * may then belong to other text.
 */
const requestScriptAnswer = async (
	helpers: HelperRequests,
	params: unknown,
): Promise<ScriptAnswer> => {
	const uri = (params as { textDocument?: { uri?: string } } | null)
		?.textDocument?.uri;
	const versionBefore = uri === undefined ? undefined : documentVersion(uri);

	const answer = await helpers.send<ScriptAnswer>("tatzeroko/script", params);
	if (uri !== undefined && documentVersion(uri) !== versionBefore) {
		return null;
	}
	return answer;
};

/**
 * The server's signature, when it has one, replaces TypeScript's hover. Its
 * typed hover replaces only one that is missing or fell back to `any`.
 */
const correctHover = (result: unknown, answer: ScriptAnswer): unknown => {
	const isTypeScriptHoverUntyped =
		!result || ANY_TYPE_PATTERN.test(hoverText(result));
	const typedHover =
		answer?.hover && isTypeScriptHoverUntyped ? answer.hover : undefined;
	const signature = answer?.signature ?? typedHover;
	if (!signature) {
		return result;
	}

	const documentation = answer?.signature ? answer.documentation : undefined;
	const documentationText = documentation ? `\n\n${documentation}` : "";
	const value = `\`\`\`typescript\n${signature}\n\`\`\`${documentationText}`;
	const range = (result as { range?: unknown } | null)?.range;

	return {
		contents: { kind: "markdown", value },
		...(range ? { range } : {}),
	};
};

/** Text of a hover, whichever of the protocol's forms it has. */
const hoverText = (hover: unknown): string => {
	const contents = (hover as { contents?: unknown }).contents;
	const parts = Array.isArray(contents) ? contents : [contents];

	return parts
		.map((part: unknown) => {
			if (typeof part === "string") {
				return part;
			}

			return (part as { value?: string } | null)?.value ?? "";
		})
		.join("\n");
};

/** Adds module names that TypeScript's own completions lack. */
const addModuleCompletions = (
	result: unknown,
	moduleItems: ReadonlyArray<{ readonly label: string }>,
): unknown => {
	if (moduleItems.length === 0) {
		return result;
	}

	const list = Array.isArray(result)
		? { isIncomplete: false, items: result }
		: ((result as { items?: unknown[]; isIncomplete?: boolean } | null) ?? {
				isIncomplete: false,
				items: [],
			});
	const offeredLabels = new Set(
		(list.items ?? []).map((item) => (item as { label?: unknown }).label),
	);

	return {
		...list,
		items: [
			...(list.items ?? []),
			...moduleItems.filter((item) => !offeredLabels.has(item.label)),
		],
	};
};
