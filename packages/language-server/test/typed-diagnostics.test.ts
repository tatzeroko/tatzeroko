// T3 and T5 of docs/native-typescript.md: what `tatzeroko/diagnostics` answers,
// with the overlay's TypeScript 7 session replaced by what it would report.
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeOverlay } from "../src/native-overlay";
import { type ProtocolSession, startProtocolSession } from "./protocol";

const URI = pathToFileURL("/tz/probe.js").href;

describe("tatzeroko/diagnostics", () => {
	let session: ProtocolSession;
	let report: () => Promise<
		Awaited<ReturnType<NativeOverlay["diagnostics"]>> | undefined
	>;

	const ask = () =>
		session.client.sendRequest("tatzeroko/diagnostics", { uri: URI });
	const open = () =>
		session.client.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri: URI,
				languageId: "javascript",
				version: 1,
				text: "a;\nbad;\n",
			},
		});

	beforeEach(async () => {
		report = async () => [
			{
				code: 2339,
				message: "no such property",
				severity: "error",
				start: 3,
				end: 6,
			},
		];
		session = await startProtocolSession({ workspaceFolders: [] });
		session.context.state.overlay = {
			diagnostics: () => report(),
			typedAt: async (_file: string, offsets: number[]) =>
				offsets.map((offset) => offset === 3),
			dispose: () => {},
		} as unknown as NativeOverlay;
	});

	afterEach(async () => {
		await session.stop();
	});

	it("answers null for a document that is not open", async () => {
		expect(await ask()).toBeNull();
	});

	it("gives the code, message, severity name and range, and nothing else", async () => {
		await open();
		expect(await ask()).toStrictEqual([
			{
				code: 2339,
				message: "no such property",
				severity: "error",
				range: {
					start: { line: 1, character: 0 },
					end: { line: 1, character: 3 },
				},
			},
		]);
	});

	it("says for each position whether the parameter there has a type", async () => {
		const typed = () =>
			session.client.sendRequest("tatzeroko/typedParameters", {
				uri: URI,
				positions: [
					{ line: 1, character: 0 },
					{ line: 0, character: 0 },
				],
			});
		expect(await typed()).toBeNull();
		await open();
		expect(await typed()).toEqual([true, false]);
	});

	it("answers null when the overlay cannot answer", async () => {
		await open();
		report = async () => undefined;
		expect(await ask()).toBeNull();
	});

	it("answers null when the text changes while the overlay works", async () => {
		await open();
		const answer = report;
		report = async () => {
			await session.client.sendNotification("textDocument/didChange", {
				textDocument: { uri: URI, version: 2 },
				contentChanges: [{ text: "changed\n" }],
			});
			// The change is read from the stream before the answer is checked.
			await new Promise((resolve) => setTimeout(resolve, 50));
			return answer();
		};
		expect(await ask()).toBeNull();
	});
});
