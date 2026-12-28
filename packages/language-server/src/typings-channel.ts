/**
 * The server's end of the typings channel, whose contract is in
 * `@tatzeroko/typescript-plugin`. It serves what `tatzeroko/typings` carries
 * to plugins of editors that cannot pass it on themselves.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import type { ProjectTypings } from "@tatzeroko/core";
import {
	type ChannelOptions,
	encodeMessage,
	MAX_MESSAGE_LENGTH,
	openChannelFolder,
	removeDeadSockets,
} from "@tatzeroko/typescript-plugin/channel";

export type TypingsChannel = {
	/** Sends every project's declarations to the plugins, now and later. */
	readonly publish: (projects: ReadonlyArray<ProjectTypings>) => void;
	/** Disconnects the plugins and removes the socket. */
	readonly close: () => void;
};

/**
 * Listens for the session's plugins. Undefined where there is no private
 * folder for the socket. Nothing it holds keeps the process alive.
 */
export const createTypingsChannel = (
	options: ChannelOptions,
	log: (message: string) => void,
): TypingsChannel | undefined => {
	const folder = openChannelFolder(options);
	if (!folder) {
		log("[tatzeroko] typings channel: no private socket folder; off");
		return undefined;
	}

	removeDeadSockets(folder);
	const path = folder.socketOf(process.pid);
	// Left by an earlier process that had this id.
	fs.rmSync(path, { force: true });

	const clients = new Set<net.Socket>();
	let latest: string | undefined;

	const send = (client: net.Socket, message: string) => {
		// One that stopped reading is dropped; it reconnects and reads the latest.
		if (client.writableLength > MAX_MESSAGE_LENGTH) {
			client.destroy();
			return;
		}
		client.write(message);
	};

	const server = net.createServer((client) => {
		clients.add(client);
		client.unref();
		client.on("error", () => {});
		client.on("close", () => clients.delete(client));
		// Plugins send nothing; reading notices that one has gone.
		client.resume();
		if (latest) {
			send(client, latest);
		}
	});
	server.on("error", (error) =>
		log(`[tatzeroko] typings channel: ${error.message}`),
	);
	server.listen(path, () => fs.chmodSync(path, 0o600));
	server.unref();

	const remove = () => fs.rmSync(path, { force: true });
	process.once("exit", remove);

	return {
		publish: (projects) => {
			const message = encodeMessage(projects);
			if (message.length > MAX_MESSAGE_LENGTH) {
				log("[tatzeroko] typings channel: declarations too large to send");
				return;
			}
			latest = message;
			for (const client of clients) {
				send(client, message);
			}
		},
		close: () => {
			for (const client of clients) {
				client.destroy();
			}
			server.close();
			remove();
			process.off("exit", remove);
		},
	};
};
