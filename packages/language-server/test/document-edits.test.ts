import type { OffsetChange } from "@tatzeroko/native";
import { describe, expect, it } from "vitest";
import type { Connection } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { createEditTrackingDocuments } from "../src/document-edits";

const URI = "file:///w/app/classes/A.cls";

/** Open documents listening on a connection whose notifications the test sends. */
const listening = () => {
	const tracking = createEditTrackingDocuments();
	const handlers = new Map<string, (event: unknown) => void>();
	const connection = new Proxy(
		{},
		{
			get: (_, name) => (handler: (event: unknown) => void) => {
				handlers.set(String(name), handler);
				return { dispose: () => {} };
			},
		},
	) as Connection;
	tracking.documents.listen(connection);
	const send = (name: string, event: unknown) => handlers.get(name)?.(event);
	return { ...tracking, send };
};

/** Applies offset changes in order, as the store does. */
const splice = (text: string, changes: ReadonlyArray<OffsetChange>) =>
	changes.reduce(
		(current, { range, text: inserted }) =>
			range
				? current.slice(0, range[0]) + inserted + current.slice(range[1])
				: inserted,
		text,
	);

describe("createEditTrackingDocuments", () => {
	it("gives each change as offsets that rebuild the document's own text", () => {
		const { documents, lastEdit, send } = listening();
		let text = "class A {\r\n\tvoid m() { }\n}\n";
		send("onDidOpenTextDocument", {
			textDocument: { uri: URI, languageId: "apex", version: 1, text },
		});
		expect(lastEdit(documents.get(URI) as TextDocument)).toBeUndefined();

		// A reference document chooses valid positions for each change in turn.
		const reference = TextDocument.create(URI, "apex", 1, text);
		let seed = 7;
		const random = (below: number) => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed % below;
		};
		const pieces = ["\r", "\n", "\r\n", "x", "😀", "{", "}", ""];
		for (let version = 2; version < 400; version++) {
			const changes = [];
			for (let count = 1 + random(3); count > 0; count--) {
				const length = reference.getText().length;
				const start = random(length + 1);
				const end = Math.min(length, start + random(4));
				const change = {
					range: {
						start: reference.positionAt(start),
						end: reference.positionAt(end),
					},
					text: pieces[random(pieces.length)],
				};
				TextDocument.update(reference, [change], version);
				changes.push(change);
			}
			send("onDidChangeTextDocument", {
				textDocument: { uri: URI, version },
				contentChanges: changes,
			});

			const document = documents.get(URI) as TextDocument;
			const edit = lastEdit(document);
			expect(edit?.version).toBe(version);
			text = splice(text, edit?.changes ?? []);
			expect(text).toBe(document.getText());
		}
	});

	it("reads a position after a joined \\r\\n as the document does, not as a fresh count", () => {
		const { documents, lastEdit, send } = listening();
		send("onDidOpenTextDocument", {
			textDocument: { uri: URI, languageId: "apex", version: 1, text: "a\nb" },
		});
		send("onDidChangeTextDocument", {
			textDocument: { uri: URI, version: 2 },
			contentChanges: [
				{
					range: {
						start: { line: 0, character: 1 },
						end: { line: 0, character: 1 },
					},
					text: "\r",
				},
			],
		});
		const document = documents.get(URI) as TextDocument;
		send("onDidChangeTextDocument", {
			textDocument: { uri: URI, version: 3 },
			contentChanges: [
				{
					range: {
						start: { line: 1, character: 0 },
						end: { line: 1, character: 0 },
					},
					text: "z",
				},
			],
		});

		const [change] = lastEdit(document)?.changes ?? [];
		expect(document.getText()).toBe(splice("a\r\nb", [change]));
	});

	it("gives a whole-text change without a range", () => {
		const { documents, lastEdit, send } = listening();
		send("onDidOpenTextDocument", {
			textDocument: { uri: URI, languageId: "apex", version: 1, text: "a" },
		});
		send("onDidChangeTextDocument", {
			textDocument: { uri: URI, version: 2 },
			contentChanges: [{ text: "class B {}" }],
		});
		expect(lastEdit(documents.get(URI) as TextDocument)).toEqual({
			version: 2,
			changes: [{ text: "class B {}" }],
		});
	});
});
