import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SignatureHelp } from "vscode-languageserver/node";
import { decorateLanguageHandlers } from "../src/handlers";
import { shouldAnswerApexFeature } from "../src/routing";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to index the workspace. */
const INDEX_MS = 10000;

const LIB = `public class Lib {
	public static Integer twice(Integer value) { return value * 2; }
	public static Integer twice(Integer value, Integer times) { return value * times; }
}`;
const USE = "public class Use {\n\tvoid m() {\n\t\tLib.twice(1, 2);\n\t}\n}";

describe("which Apex features answer", () => {
	it("follows off and always, and in auto answers where Salesforce does not", () => {
		for (const salesforce of ["present", "absent", undefined] as const) {
			expect(shouldAnswerApexFeature("off", false, salesforce)).toBe(false);
			expect(shouldAnswerApexFeature("always", true, salesforce)).toBe(true);
			expect(shouldAnswerApexFeature("auto", false, salesforce)).toBe(true);
			expect(shouldAnswerApexFeature(undefined, false, salesforce)).toBe(true);
		}
		// Where Salesforce's server answers, auto leaves it to that server
		// when its extension is there, and answers otherwise.
		expect(shouldAnswerApexFeature("auto", true, "present")).toBe(false);
		expect(shouldAnswerApexFeature("auto", true, "absent")).toBe(true);
		expect(shouldAnswerApexFeature("auto", true, undefined)).toBe(true);
	});
});

// Signature help over the protocol, as a client asks for it.
describe("signature help over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const use = () => path.join(base, "src/classes/Use.cls");
	const uri = () => pathToFileURL(use()).href;

	const start = async (
		initializationOptions: Record<string, unknown> = {},
		capabilities: object = {},
	) => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			initializationOptions,
			capabilities,
		});
		const end = Date.now() + INDEX_MS;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 1) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		await session.client.sendNotification("textDocument/didOpen", {
			textDocument: { uri: uri(), languageId: "apex", version: 1, text: USE },
		});
	};
	/** Signature help after `needle` in the document's current text. */
	const helpAfter = (text: string, needle: string) => {
		const offset = text.indexOf(needle) + needle.length;
		const before = text.slice(0, offset).split("\n");
		return session.client.sendRequest<SignatureHelp | null>(
			"textDocument/signatureHelp",
			{
				textDocument: { uri: uri() },
				position: {
					line: before.length - 1,
					character: before[before.length - 1].length,
				},
			},
		);
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-sh-")));
		fs.mkdirSync(path.join(base, "src/classes"), { recursive: true });
		fs.writeFileSync(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(path.join(base, "src/classes/Lib.cls"), LIB);
		fs.writeFileSync(use(), USE);
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("declares signature help and answers with the overloads", async () => {
		await start();
		const help = await helpAfter(USE, "twice(1, ");
		expect(help).toEqual({
			signatures: [
				{
					label: "Integer twice(Integer value)",
					parameters: [{ label: "Integer value" }],
				},
				{
					label: "Integer twice(Integer value, Integer times)",
					parameters: [{ label: "Integer value" }, { label: "Integer times" }],
				},
			],
			activeSignature: 1,
			activeParameter: 1,
		});
	});

	it("labels parameters by offsets when the client takes them", async () => {
		await start(
			{},
			{
				textDocument: {
					signatureHelp: {
						signatureInformation: {
							parameterInformation: { labelOffsetSupport: true },
						},
					},
				},
			},
		);
		const help = await helpAfter(USE, "twice(");
		expect(help?.signatures[1].parameters).toEqual([
			{ label: [14, 27] },
			{ label: [29, 42] },
		]);
	});

	it("answers from the document's latest text", async () => {
		await start();
		const changed = USE.replace("Lib.twice(1, 2);", "Lib.twice(");
		await session.client.sendNotification("textDocument/didChange", {
			textDocument: { uri: uri(), version: 2 },
			contentChanges: [{ text: changed }],
		});
		expect((await helpAfter(changed, "twice("))?.activeParameter).toBe(0);
		expect(await helpAfter(changed, "Lib")).toBeNull();
	});

	it("answers nothing when off, and follows a change of the setting", async () => {
		await start({ apexSignatureHelp: "off" });
		expect(await helpAfter(USE, "twice(")).toBeNull();
		await session.client.sendNotification("tatzeroko/settings", {
			apexSignatureHelp: "auto",
			salesforceApex: "present",
		});
		expect((await helpAfter(USE, "twice("))?.signatures).toHaveLength(2);
		await session.client.sendNotification("tatzeroko/settings", {
			apexSignatureHelp: "off",
		});
		expect(await helpAfter(USE, "twice(")).toBeNull();
	});

	it("answers nothing to a cancelled request", async () => {
		await start();
		// The handler itself, as the connection calls it: over the in-memory
		// streams a cancellation may arrive after the request is handled.
		let handler:
			| ((
					params: unknown,
					token: { isCancellationRequested: boolean },
			  ) => unknown)
			| undefined;
		decorateLanguageHandlers({
			...session.context,
			connection: new Proxy(session.context.connection, {
				get: (target, property, receiver) =>
					property === "onSignatureHelp"
						? (registered: typeof handler) => {
								handler = registered;
							}
						: Reflect.get(target, property, receiver),
			}),
		});
		// A request over the stream is handled after `didOpen`: the document is open.
		expect(await helpAfter(USE, "twice(")).not.toBeNull();
		const params = {
			textDocument: { uri: uri() },
			position: { line: 2, character: 12 },
		};
		expect(
			handler?.(params, { isCancellationRequested: false }),
		).not.toBeNull();
		expect(handler?.(params, { isCancellationRequested: true })).toBeNull();
	});
});
