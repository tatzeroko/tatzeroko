import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	documentSymbolStatus,
	documentSymbols,
	misplacedSymbols,
	NAVIGATION_OUTLINE,
	navigationProbe,
	outlineLines,
	readyStatus,
} from "../apex-features";
import { poll } from "../support";

/** How long VS Code may take to ask for an outline after a registration. */
const REASK_MS = 30_000;

/**
 * What happened to an Apex document opened before the server registered
 * document symbols: when it was opened, when the server registered them,
 * and how many requests the server then had, though nothing here asked.
 */
let opened:
	| { openedAt: number; registeredAt?: number; requests: number }
	| undefined;

// A root hook: it runs before any test of any file in the suite, so no test
// has asked for symbols yet, and the server is still starting. The server
// registers document symbols after its first scan, and LSP has no refresh
// request for them; VS Code's breadcrumbs and sticky scroll ask the active
// editor's outline again when a provider registers. Every request the
// server counts here is such a request: with dynamic registration the client
// sends none before it, and this file asks for none.
suiteSetup(async function () {
	this.timeout(180_000);
	const document = await vscode.workspace.openTextDocument(navigationProbe());
	await vscode.window.showTextDocument(document);
	const openedAt = Date.now();
	await readyStatus();
	const status = await poll(
		documentSymbolStatus,
		({ requests }) => requests > 0,
		REASK_MS,
	);
	opened = { openedAt, ...status };
});

// Without Salesforce's extensions, Tatzeroko's outline is the only one.
suite("Apex document symbols, Salesforce's Apex extension absent", () => {
	test("VS Code asks again for a document opened before the registration", () => {
		console.log(`D0 reask ${JSON.stringify(opened)}`);
		assert.ok(opened?.registeredAt, "the server never registered");
		assert.ok(
			opened.openedAt < opened.registeredAt,
			"the document was opened after the registration, which then proves nothing",
		);
		assert.ok(opened.requests > 0, "VS Code did not ask again");
	});

	test("outlines an Apex file with kinds, nesting and parameter types", async () => {
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		await vscode.window.showTextDocument(document);
		const symbols = await poll(
			() => documentSymbols(document),
			(answer) => answer.length > 0,
			60_000,
		);
		console.log(`D0 outline ${JSON.stringify(outlineLines(symbols))}`);
		assert.deepStrictEqual(outlineLines(symbols), NAVIGATION_OUTLINE);
		assert.deepStrictEqual(misplacedSymbols(symbols), []);
		// The selection is the name; the range starts at the first modifier.
		const [probe] = symbols;
		assert.strictEqual(
			document.getText(probe.selectionRange),
			"NavigationProbe",
		);
		assert.ok(
			document
				.lineAt(probe.range.start.line)
				.text.startsWith("public with sharing class"),
		);
		const status = await documentSymbolStatus();
		assert.strictEqual(status.mode, "auto");
		assert.strictEqual(status.salesforce, "disabled");
	});

	test("leaves a script's outline to TypeScript", async () => {
		const script = await vscode.workspace.openTextDocument(
			path.join(
				path.dirname(navigationProbe()),
				// Not a component another test moves: an open document would
				// keep its old place.
				"../lwc/typedProbe/typedProbe.js",
			),
		);
		await vscode.window.showTextDocument(script);
		const before = (await documentSymbolStatus()).requests;
		const symbols = await poll(
			() => documentSymbols(script),
			(answer) => answer.length > 0,
			60_000,
		);
		assert.ok(symbols.length > 0, "TypeScript gave no outline");
		// The selector holds Apex files only: Tatzeroko is never asked.
		assert.strictEqual((await documentSymbolStatus()).requests, before);
	});

	test("follows tatzeroko.apex.documentSymbols without a reload", async () => {
		const document = await vscode.workspace.openTextDocument(navigationProbe());
		const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
		try {
			await settings.update(
				"documentSymbols",
				"off",
				vscode.ConfigurationTarget.Global,
			);
			assert.deepStrictEqual(
				await poll(
					() => documentSymbols(document),
					(answer) => answer.length === 0,
					20_000,
				),
				[],
			);
			assert.strictEqual((await documentSymbolStatus()).mode, "off");
		} finally {
			await settings.update(
				"documentSymbols",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
		}
		const restored = await poll(
			() => documentSymbols(document),
			(answer) => answer.length > 0,
			20_000,
		);
		assert.deepStrictEqual(outlineLines(restored), NAVIGATION_OUTLINE);
	});
});
