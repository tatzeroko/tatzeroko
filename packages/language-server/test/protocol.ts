import { PassThrough } from "node:stream";
import {
	createConnection,
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-languageserver/node";
import { createConnectedSchemas } from "../src/connected";
import type { ServerContext } from "../src/context";
import { createEditTrackingDocuments } from "../src/document-edits";
import { decorateLanguageHandlers } from "../src/handlers";
import { decorateLifecycle } from "../src/lifecycle";
import { decorateRequests } from "../src/requests";

/** A server in this process, and the client speaking to it over streams. */
export type ProtocolSession = {
	readonly client: MessageConnection;
	readonly context: ServerContext;
	readonly capabilities: { workspace?: unknown };
	/** The messages the server logged, as `window/logMessage` sends them. */
	readonly logs: string[];
	/** Shuts the server down and closes the client. */
	readonly stop: () => Promise<void>;
};

/**
 * Starts the server over in-memory streams and initializes it, as a client
 * does. `prepare` registers the client's handlers before it listens.
 */
export const startProtocolSession = async ({
	workspaceFolders,
	capabilities = {},
	initializationOptions = {},
	prepare,
}: {
	workspaceFolders: ReadonlyArray<{ uri: string; name: string }>;
	capabilities?: object;
	initializationOptions?: Record<string, unknown>;
	prepare?: (client: MessageConnection) => void;
}): Promise<ProtocolSession> => {
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const connection = createConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	const { documents, lastEdit } = createEditTrackingDocuments();
	const context: ServerContext = {
		connection,
		documents,
		lastEdit,
		state: {
			options: {},
			connected: createConnectedSchemas(),
			canWatchFiles: false,
			canFollowWorkspaceFolders: false,
		},
	};
	decorateLifecycle(context);
	decorateLanguageHandlers(context);
	decorateRequests(context);
	documents.listen(connection);
	connection.listen();

	const client = createMessageConnection(
		new StreamMessageReader(toClient),
		new StreamMessageWriter(toServer),
	);
	const logs: string[] = [];
	client.onNotification("window/logMessage", ({ message }) => {
		logs.push(message);
	});
	client.onNotification(() => {});
	prepare?.(client);
	client.listen();

	const result = await client.sendRequest<{
		capabilities: { workspace?: unknown };
	}>("initialize", {
		processId: null,
		rootUri: null,
		workspaceFolders,
		capabilities,
		initializationOptions,
	});
	await client.sendNotification("initialized", {});

	return {
		client,
		context,
		capabilities: result.capabilities,
		logs,
		stop: async () => {
			await client.sendRequest("shutdown");
			client.dispose();
		},
	};
};
