import { createConnection, ProposedFeatures } from "vscode-languageserver/node";
import { createConnectedSchemas } from "./connected";
import type { ServerContext } from "./context";
import { createEditTrackingDocuments } from "./document-edits";
import { decorateLanguageHandlers } from "./handlers";
import { decorateLifecycle } from "./lifecycle";
import { decorateRequests } from "./requests";

export { loadApexFactsBackend } from "./apex-facts-backend";
export { loadRustSemanticBackend } from "./rust-semantic-backend";
export {
	createWorkspaceService,
	type WorkspaceService,
} from "./workspace";

/**
 * Starts the Tatzeroko language server on the process's standard streams or
 * the transport named on its command line.
 */
export const startServer = (): void => {
	const connection = createConnection(ProposedFeatures.all);
	const { documents, lastEdit } = createEditTrackingDocuments();

	const context: ServerContext = {
		connection,
		documents,
		lastEdit,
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
