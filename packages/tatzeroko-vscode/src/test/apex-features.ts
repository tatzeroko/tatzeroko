import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import { poll } from "./support";

// Shared by the suites that check Apex signature help in each state of
// Salesforce's Apex extension: absent, disabled, enabled, and answering.

const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";

/** The fixture class whose calls the checks ask about. */
export const openProbe = async (): Promise<vscode.TextDocument> => {
	const document = await vscode.workspace.openTextDocument(
		path.join(root(), "force-app/main/default/classes/CoverageProbe.cls"),
	);
	await vscode.window.showTextDocument(document);
	return document;
};

/** Every signature label VS Code collects after `after`, from every provider. */
export const signatureLabels = async (
	document: vscode.TextDocument,
	after: string,
	trigger = "(",
): Promise<string[]> => {
	const offset = document.getText().indexOf(after);
	assert.ok(offset >= 0, `${after} is not in ${document.fileName}`);
	const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
		"vscode.executeSignatureHelpProvider",
		document.uri,
		document.positionAt(offset + after.length),
		trigger,
	);
	return (help?.signatures ?? []).map(({ label }) => label);
};

/** The status report once the server is ready. */
export const readyStatus = async (): Promise<string> => {
	await vscode.extensions
		.getExtension("tatzeroko.tatzeroko-vscode")
		?.activate();
	const status = await poll(
		async () =>
			await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
		(text) => /Server: ready/.test(text),
		120000,
	);
	assert.match(status, /Server: ready/);
	return status;
};

export const OVERLOADS = [
	"Integer twice(Integer value)",
	"Integer twice(Integer value, Integer times)",
];

/** Tatzeroko's signature help on the probe's overloaded call, once indexed. */
export const probeOverloads = async (
	document: vscode.TextDocument,
): Promise<string[]> =>
	poll(
		() => signatureLabels(document, "CoverageProbe.twice("),
		(labels) => labels.length > 0,
		60000,
	);

/**
 * Completion labels VS Code collects after `after` from every provider, but
 * its word-based suggestions (kind `Text`, which Tatzeroko never gives).
 */
export const completionLabels = async (
	document: vscode.TextDocument,
	after: string,
): Promise<string[]> => {
	const offset = document.getText().indexOf(after);
	assert.ok(offset >= 0, `${after} is not in ${document.fileName}`);
	const list = await vscode.commands.executeCommand<vscode.CompletionList>(
		"vscode.executeCompletionItemProvider",
		document.uri,
		document.positionAt(offset + after.length),
	);
	return (list?.items ?? [])
		.filter(({ kind }) => kind !== vscode.CompletionItemKind.Text)
		.map(({ label }) => (typeof label === "string" ? label : label.label));
};

/** Tatzeroko's SOQL completion on the probe's query, once indexed: objects, then fields. */
export const probeSoql = async (
	document: vscode.TextDocument,
): Promise<{ objects: string[]; fields: string[] }> => {
	const objects = await poll(
		() => completionLabels(document, "FROM "),
		(labels) => labels.includes("Probe__c"),
		60000,
	);
	const fields = await completionLabels(document, "WHERE ");
	return { objects, fields };
};

/** The nested project's probe, which Salesforce's Apex server does not read. */
export const openNestedProbe = async (): Promise<vscode.TextDocument> => {
	const document = await vscode.workspace.openTextDocument(
		path.join(root(), "multi/user/src/classes/MpProbe.cls"),
	);
	await vscode.window.showTextDocument(document);
	return document;
};

/** Members completed after `after`, once some are, from every provider. */
export const memberLabels = (
	document: vscode.TextDocument,
	after: string,
	expected: string,
): Promise<string[]> =>
	poll(
		() => completionLabels(document, after),
		(labels) => labels.includes(expected),
		120000,
	);

/** The fixture class whose outline the document symbol checks read. */
export const navigationProbe = () =>
	path.join(root(), "force-app/main/default/classes/NavigationProbe.cls");

/** NavigationProbe's outline as Tatzeroko gives it, a line per symbol. */
export const NAVIGATION_OUTLINE = [
	"Class NavigationProbe",
	"  Interface Shape",
	"    Method area ()",
	"  Class Base",
	"    Method sides ()",
	"  Class Square",
	"    Method area ()",
	"    Method sides ()",
	"  Method measure (Shape)",
	"  Method helper (Integer)",
	"  Method start ()",
];

/**
 * Every provider's document symbols for a document, merged as VS Code
 * merges them: the outline the editor shows.
 */
export const documentSymbols = async (
	document: vscode.TextDocument,
): Promise<vscode.DocumentSymbol[]> =>
	(await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
		"vscode.executeDocumentSymbolProvider",
		document.uri,
	)) ?? [];

/** `Kind name detail` per symbol, indented by depth. */
export const outlineLines = (
	symbols: ReadonlyArray<vscode.DocumentSymbol>,
	depth = 0,
): string[] =>
	symbols.flatMap((symbol) => [
		`${"  ".repeat(depth)}${vscode.SymbolKind[symbol.kind]} ${symbol.name}${symbol.detail ? ` ${symbol.detail}` : ""}`,
		...outlineLines(symbol.children ?? [], depth + 1),
	]);

/** The symbols whose range does not hold their selection range or children. */
export const misplacedSymbols = (
	symbols: ReadonlyArray<vscode.DocumentSymbol>,
): string[] =>
	symbols.flatMap((symbol) => [
		...(symbol.range.contains(symbol.selectionRange) &&
		(symbol.children ?? []).every((child) => symbol.range.contains(child.range))
			? []
			: [symbol.name]),
		...misplacedSymbols(symbol.children ?? []),
	]);

/** The document symbol line of `tatzeroko.showStatus`, read. */
export const documentSymbolStatus = async () => {
	const text =
		(await vscode.commands.executeCommand<string>("tatzeroko.showStatus")) ??
		"";
	const match =
		/Apex document symbols: (\S+); Salesforce's outline setting (\S+); (?:registered (\S+)|([^,]+)), (\d+) requests/.exec(
			text,
		);
	assert.ok(match, `no document symbol line in the status:\n${text}`);
	const [, mode, salesforce, registered, registration, requests] = match;
	return {
		mode,
		salesforce,
		registeredAt: registered ? Date.parse(registered) : undefined,
		registration: registration ?? "registered",
		requests: Number(requests),
	};
};

/**
 * Every provider's workspace symbols for a query, merged as VS Code merges
 * them for its symbol search. The command does not resolve them: a symbol
 * whose provider resolves its range on selection has none here.
 */
export const workspaceSymbols = async (
	query: string,
): Promise<vscode.SymbolInformation[]> =>
	(await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
		"vscode.executeWorkspaceSymbolProvider",
		query,
	)) ?? [];

/** `Kind container.name file` per Apex symbol, sorted, the order VS Code's own being by score. */
export const apexSymbolLines = (
	symbols: ReadonlyArray<vscode.SymbolInformation>,
): string[] =>
	symbols
		.filter(({ location }) => /\.(cls|trigger)$/.test(location.uri.fsPath))
		.map(
			({ kind, containerName, name, location }) =>
				`${vscode.SymbolKind[kind]} ${containerName ? `${containerName}.` : ""}${name} ${path.basename(location.uri.fsPath)}`,
		)
		.sort();

/** NavigationProbe's symbols that `sides` finds, as `apexSymbolLines` gives them. */
export const SIDES_SYMBOLS = [
	"Method NavigationProbe.Base.sides NavigationProbe.cls",
	"Method NavigationProbe.Square.sides NavigationProbe.cls",
];

/** `Kind name (detail) file:line` of a hierarchy item, its name's line. */
const hierarchyLine = ({
	kind,
	name,
	detail,
	uri,
	selectionRange,
}: vscode.TypeHierarchyItem | vscode.CallHierarchyItem) =>
	`${vscode.SymbolKind[kind]} ${name}${detail ? ` (${detail})` : ""} ${path.basename(uri.fsPath)}:${selectionRange.start.line + 1}`;

/**
 * The type hierarchy at the first `at` in NavigationProbe, once indexed:
 * the prepared items, then the first one's supertypes and subtypes, as
 * VS Code's commands give them from the one provider it asks.
 */
export const probeTypeHierarchy = async (at: string) => {
	const document = await vscode.workspace.openTextDocument(navigationProbe());
	await vscode.window.showTextDocument(document);
	const offset = document.getText().indexOf(at);
	assert.ok(offset >= 0, `${at} is not in ${document.fileName}`);
	const position = document.positionAt(offset + 1);
	const prepared = await poll(
		async () =>
			(await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>(
				"vscode.prepareTypeHierarchy",
				document.uri,
				position,
			)) ?? [],
		(items) => items.length > 0,
		60_000,
	);
	const [first] = prepared;
	const related = async (command: string) =>
		first
			? (
					(await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>(
						command,
						first,
					)) ?? []
				).map(hierarchyLine)
			: [];
	return {
		prepared: prepared.map(hierarchyLine),
		supertypes: await related("vscode.provideSupertypes"),
		subtypes: await related("vscode.provideSubtypes"),
	};
};

/** NavigationProbe's hierarchy at `Square extends`, as `probeTypeHierarchy` gives it. */
export const SQUARE_HIERARCHY = {
	prepared: ["Class Square (NavigationProbe) NavigationProbe.cls:13"],
	supertypes: [
		"Class Base (NavigationProbe) NavigationProbe.cls:8",
		"Interface Shape (NavigationProbe) NavigationProbe.cls:5",
	],
	subtypes: [],
};

/**
 * Every provider's implementations at the first `at` in NavigationProbe,
 * once some are, merged as VS Code merges them: `file:line` of each
 * target's name.
 */
export const probeImplementations = async (at: string): Promise<string[]> => {
	const document = await vscode.workspace.openTextDocument(navigationProbe());
	await vscode.window.showTextDocument(document);
	const offset = document.getText().indexOf(at);
	assert.ok(offset >= 0, `${at} is not in ${document.fileName}`);
	const answers = await poll(
		async () =>
			(await vscode.commands.executeCommand<
				Array<vscode.Location | vscode.LocationLink>
			>(
				"vscode.executeImplementationProvider",
				document.uri,
				document.positionAt(offset + 1),
			)) ?? [],
		(list) => list.length > 0,
		60_000,
	);
	return answers.map((answer) => {
		const [uri, range] =
			"targetUri" in answer
				? [answer.targetUri, answer.targetSelectionRange ?? answer.targetRange]
				: [answer.uri, answer.range];
		return `${path.basename(uri.fsPath)}:${range.start.line + 1}`;
	});
};

/** The classes implementing NavigationProbe's `Shape`, as `probeImplementations` gives them. */
export const SHAPE_IMPLEMENTATIONS = ["NavigationProbe.cls:13"];

/**
 * The call hierarchy at the first `at` in NavigationProbe, once indexed:
 * the prepared items, then the first one's outgoing and incoming calls
 * with the lines of the calls, as VS Code's commands give them from the
 * one provider it asks.
 */
export const probeCallHierarchy = async (at: string) => {
	const document = await vscode.workspace.openTextDocument(navigationProbe());
	await vscode.window.showTextDocument(document);
	const offset = document.getText().indexOf(at);
	assert.ok(offset >= 0, `${at} is not in ${document.fileName}`);
	const position = document.positionAt(offset + 1);
	const prepared = await poll(
		async () =>
			(await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
				"vscode.prepareCallHierarchy",
				document.uri,
				position,
			)) ?? [],
		(items) => items.length > 0,
		60_000,
	);
	const [first] = prepared;
	const outgoing = first
		? ((await vscode.commands.executeCommand<
				vscode.CallHierarchyOutgoingCall[]
			>("vscode.provideOutgoingCalls", first)) ?? [])
		: [];
	const incoming = first
		? ((await vscode.commands.executeCommand<
				vscode.CallHierarchyIncomingCall[]
			>("vscode.provideIncomingCalls", first)) ?? [])
		: [];
	const lines = (item: vscode.CallHierarchyItem, ranges: vscode.Range[]) =>
		`${hierarchyLine(item)} <- ${ranges.map(({ start }) => start.line + 1).join(",")}`;
	return {
		prepared: prepared.map(hierarchyLine),
		outgoing: outgoing.map(({ to, fromRanges }) => lines(to, fromRanges)),
		incoming: incoming.map(({ from, fromRanges }) => lines(from, fromRanges)),
	};
};

/** NavigationProbe's call hierarchy at `measure(`, as `probeCallHierarchy` gives it. */
export const MEASURE_CALLS = {
	prepared: [
		"Method measure (NavigationProbe · (Shape)) NavigationProbe.cls:21",
	],
	outgoing: [
		"Method helper (NavigationProbe) NavigationProbe.cls:24 <- 22",
		"Method area (NavigationProbe.Shape) NavigationProbe.cls:6 <- 22",
		"Method area (possible: via NavigationProbe.Shape.area · NavigationProbe.Square) NavigationProbe.cls:14 <- 22",
	],
	incoming: ["Method start (NavigationProbe) NavigationProbe.cls:27 <- 28"],
};

/** The method implementing NavigationProbe's `Shape.area`, as `probeImplementations` gives it. */
export const AREA_IMPLEMENTATIONS = ["NavigationProbe.cls:14"];
