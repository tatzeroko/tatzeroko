import {
	createConnection,
	ProposedFeatures,
	TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { createConnectedSchemas } from "./connected";
import type { ServerContext } from "./context";
import { decorateLanguageHandlers } from "./handlers";
import { decorateLifecycle } from "./lifecycle";
import { decorateRequests } from "./requests";

/**
 * Starts the Tatzeroko language server on the process's standard streams or
 * the transport named on its command line.
 */
export const startServer = (): void => {
	const connection = createConnection(ProposedFeatures.all);
	const documents = new TextDocuments(TextDocument);

	const context: ServerContext = {
		connection,
		documents,
		state: {
			options: {},
			connected: createConnectedSchemas({
				log: (message) => connection.console.error(message),
			}),
			canWatchFiles: false,
			canFollowWorkspaceFolders: false,
		},
	};

	decorateLifecycle(context);
	decorateLanguageHandlers(context);
	decorateRequests(context);

	documents.listen(connection);
	connection.listen();
};
