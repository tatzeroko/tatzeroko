import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ResponseError } from "vscode-languageserver/node";
import { type ProtocolSession, startProtocolSession } from "./protocol";

/** Longest wait for the server to do what a test waits for. */
const WAIT_MS = 10000;

const waitFor = async <T>(
	read: () => T | Promise<T>,
	isDone: (value: T) => boolean,
) => {
	const end = Date.now() + WAIT_MS;
	let value = await read();
	while (!isDone(value) && Date.now() < end) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		value = await read();
	}
	return value;
};

describe("failures over the protocol", () => {
	let root: string;
	let session: ProtocolSession | undefined;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-pf-")));
		fs.mkdirSync(path.join(root, "src/lwc/card"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(
			path.join(root, "src/lwc/card/card.js"),
			"export default 1;\n",
		);
	});

	afterEach(async () => {
		await session?.stop();
		session = undefined;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("logs a refused watcher registration, and keeps running", async () => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(root).href, name: "root" }],
			capabilities: {
				workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
			},
			prepare: (client) => {
				client.onRequest("client/registerCapability", () => {
					throw new ResponseError(-32603, "registration refused");
				});
			},
		});
		const { client, logs } = session;

		const logged = await waitFor(
			() => logs.filter((message) => /refused to watch/.test(message)),
			(found) => found.length > 0,
		);
		expect(logged).toEqual([expect.stringContaining("registration refused")]);
		const status = await waitFor(
			() => client.sendRequest<{ projects?: number }>("tatzeroko/status"),
			(answer) => answer.projects === 1,
		);
		expect(status.projects).toBe(1);
	});

	// The extension logs what reaches it; the server sends the reason along.
	it("answers a helper request whose handler throws with an error naming why", async () => {
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(root).href, name: "root" }],
		});
		const { client, context } = session;
		const service = await waitFor(
			() => context.state.service,
			(found) => found !== undefined,
		);
		if (!service) {
			throw new Error("the server never created its workspace service");
		}
		context.state.service = {
			...service,
			signature: () => {
				throw new Error("the index broke");
			},
		};
		const uri = pathToFileURL(path.join(root, "src/lwc/card/card.js")).href;
		await client.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri,
				languageId: "javascript",
				version: 1,
				text: "export default 1;\n",
			},
		});

		const failure = await client
			.sendRequest("tatzeroko/script", {
				textDocument: { uri },
				position: { line: 0, character: 15 },
			})
			.then(
				() => undefined,
				(error: unknown) => error,
			);

		expect(failure).toBeInstanceOf(ResponseError);
		expect(failure).toMatchObject({
			code: -32603,
			message: expect.stringContaining("the index broke"),
		});
	});
});
