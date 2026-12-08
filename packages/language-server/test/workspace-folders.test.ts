import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createConnection,
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
	TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { ServerContext } from "../src/context";
import { decorateLifecycle } from "../src/lifecycle";
import { decorateRequests } from "../src/requests";

/** Longest wait for the server to index after a notification. */
const INDEX_MS = 10000;

// The server over in-memory streams, as a client speaks to it.
describe("workspace folders over the protocol", () => {
	let base: string;
	let first: string;
	let second: string;
	let client: MessageConnection;

	const project = (root: string, className: string) => {
		fs.mkdirSync(path.join(root, "src/classes"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"src"}]}',
		);
		fs.writeFileSync(
			path.join(root, `src/classes/${className}.cls`),
			`public class ${className} {}`,
		);
	};
	const folder = (root: string) => ({
		uri: pathToFileURL(root).href,
		name: path.basename(root),
	});
	const projects = async () =>
		(await client.sendRequest<{ projects?: number }>("tatzeroko/status"))
			.projects;
	const settle = async (expected: number) => {
		const end = Date.now() + INDEX_MS;
		let found = await projects();
		while (found !== expected && Date.now() < end) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			found = await projects();
		}
		return found;
	};

	const start = async (initializationOptions: Record<string, unknown> = {}) => {
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const connection = createConnection(
			new StreamMessageReader(toServer),
			new StreamMessageWriter(toClient),
		);
		const documents = new TextDocuments(TextDocument);
		const context: ServerContext = {
			connection,
			documents,
			state: {
				options: {},
				canWatchFiles: false,
				canFollowWorkspaceFolders: false,
			},
		};
		decorateLifecycle(context);
		decorateRequests(context);
		documents.listen(connection);
		connection.listen();

		client = createMessageConnection(
			new StreamMessageReader(toClient),
			new StreamMessageWriter(toServer),
		);
		client.onNotification(() => {});
		client.listen();

		const result = await client.sendRequest<{
			capabilities: { workspace?: unknown };
		}>("initialize", {
			processId: null,
			rootUri: null,
			workspaceFolders: [folder(first)],
			capabilities: { workspace: { workspaceFolders: true } },
			initializationOptions,
		});
		await client.sendNotification("initialized", {});
		return result.capabilities;
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-wf-")));
		first = path.join(base, "first");
		second = path.join(base, "second");
		project(first, "First");
		project(second, "Second");
	});

	afterEach(async () => {
		await client.sendRequest("shutdown");
		client.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("declares workspace folders, and follows those added and removed", async () => {
		const capabilities = await start();
		expect(capabilities.workspace).toEqual({
			workspaceFolders: { supported: true, changeNotifications: true },
		});
		expect(await settle(1)).toBe(1);

		await client.sendNotification("workspace/didChangeWorkspaceFolders", {
			event: { added: [folder(second)], removed: [] },
		});
		expect(await settle(2)).toBe(2);

		await client.sendNotification("workspace/didChangeWorkspaceFolders", {
			event: { added: [], removed: [folder(first)] },
		});
		expect(await settle(1)).toBe(1);
	});

	it("keeps the one folder the workspaceRoot option names", async () => {
		const capabilities = await start({ workspaceRoot: first });
		expect(capabilities.workspace).toBeUndefined();
		expect(await settle(1)).toBe(1);
	});
});
