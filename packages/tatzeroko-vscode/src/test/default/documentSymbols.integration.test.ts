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

/** How long the request count must stay put to count as settled. */
const SETTLE_MS = 3_000;

/**
 * What happened to an Apex document opened while the server was starting:
 * when it was opened, when the server registered document symbols, and how
 * many requests the server then had, though nothing here asked.
 */
let opened:
	| { openedAt: number; registeredAt?: number; requests: number }
	| undefined;

// A root hook: it runs before any test of any file in the suite, so no test
// has asked for symbols yet, and the server may still be starting. The server
// registers document symbols after its first scan, and LSP has no refresh
// request for them; VS Code's breadcrumbs and sticky scroll ask the active
// editor's outline again when a provider registers. With dynamic
// registration the client sends no request before it, and this file asks
// for none here.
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

/** The document symbol status once its request count has stopped moving. */
const settledStatus = async () => {
	const end = Date.now() + REASK_MS;
	let status = await documentSymbolStatus();
	while (Date.now() < end) {
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
		const next = await documentSymbolStatus();
		if (next.requests === status.requests) {
			return next;
		}
		status = next;
	}
	assert.fail(`the request count kept moving: ${status.requests}`);
};

// Without Salesforce's extensions, Tatzeroko's outline is the only one.
suite("Apex document symbols, Salesforce's Apex extension absent", () => {
	// How fast the server starts decides whether it registers before or
	// after the editor opens, so the startup proves the re-ask only when the
	// editor opened first. The test therefore also unregisters and registers
	// again through the setting, with the editor open and shown, and asks
	// for no outline itself.
	test("VS Code asks again for a document opened before the registration", async function () {
		this.timeout(120_000);
		console.log(`D0 reask startup ${JSON.stringify(opened)}`);
		assert.ok(opened?.registeredAt, "the server never registered");
		if (opened.openedAt < opened.registeredAt) {
			assert.ok(opened.requests > 0, "VS Code did not ask again at startup");
		}

		const document = await vscode.workspace.openTextDocument(navigationProbe());
		await vscode.window.showTextDocument(document);
		const settings = vscode.workspace.getConfiguration("tatzeroko.apex");
		try {
			await settings.update(
				"documentSymbols",
				"off",
				vscode.ConfigurationTarget.Global,
			);
			const off = await poll(
				documentSymbolStatus,
				({ registration }) => registration === "not registered",
				20_000,
			);
			assert.strictEqual(off.registration, "not registered");
			assert.strictEqual(off.mode, "off");
			// A request VS Code sent before it learned of the unregistration
			// must not count as the re-ask.
			const { requests: before } = await settledStatus();

			await settings.update(
				"documentSymbols",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
			const registered = await poll(
				documentSymbolStatus,
				({ registeredAt }) => registeredAt !== undefined,
				20_000,
			);
			assert.ok(registered.registeredAt, "the server did not register again");
			assert.strictEqual(registered.mode, "auto");
			const after = await poll(
				documentSymbolStatus,
				({ requests }) => requests > before,
				REASK_MS,
			);
			console.log(`D0 reask toggle ${JSON.stringify({ before, ...after })}`);
			assert.ok(
				after.requests > before,
				"VS Code did not ask again after the registration",
			);
		} finally {
			await settings.update(
				"documentSymbols",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
		}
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
