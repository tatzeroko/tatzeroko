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
	createServerHandshake,
	encodeMessage,
	isOwnSocket,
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
 * Listens for the session's plugins. Undefined where the channel cannot be
 * kept private. Nothing it holds keeps the process alive.
 */
export const createTypingsChannel = (
	options: ChannelOptions,
	log: (message: string) => void,
): TypingsChannel | undefined => {
	const folder = openChannelFolder(options);
	if (!folder) {
		log(
			"[tatzeroko] typings channel: no private endpoint (Windows needs a secret); off",
		);
		return undefined;
	}

	// A pipe goes with its process and is no file: none of what a socket needs.
	const isPipe = folder.secret !== undefined;
	if (!isPipe) {
		removeDeadSockets(folder);
	}
	const path = folder.socketOf(process.pid);
	// A previous instance with this process id may have left a socket.
	// Never unlink another kind of entry, including a dangling symlink.
	const remove = () => {
		if (!isPipe && isOwnSocket(path)) {
			fs.rmSync(path, { force: true });
		}
	};
	try {
		remove();
		if (!isPipe && fs.lstatSync(path, { throwIfNoEntry: false })) {
			log("[tatzeroko] typings channel: occupied socket path; off");
			return undefined;
		}
	} catch {
		log("[tatzeroko] typings channel: inaccessible socket path; off");
		return undefined;
	}

	/** Plugins that may be sent declarations. */
	const clients = new Set<net.Socket>();
	/** Pipe readers behind, which get the latest set once they have caught up. */
	const behind = new WeakSet<net.Socket>();
	let latest: string | undefined;

	const send = (client: net.Socket, message: string) => {
		// A plugin does not reconnect to a pipe, so its reader is not dropped.
		if (isPipe && client.writableNeedDrain) {
			if (!behind.has(client)) {
				behind.add(client);
				client.once("drain", () => {
					behind.delete(client);
					send(client, latest ?? message);
				});
			}
			return;
		}
		// One that stopped reading is dropped; it reconnects and reads the latest.
		if (client.writableLength > MAX_MESSAGE_LENGTH) {
			client.destroy();
			return;
		}
		client.write(message);
	};

	const handshake =
		folder.secret === undefined
			? undefined
			: createServerHandshake({ secret: folder.secret, endpoint: path });

	const join = (client: net.Socket) => {
		clients.add(client);
		// Plugins send nothing more; reading notices that one has gone.
		client.resume();
		if (latest) {
			send(client, latest);
		}
	};

	/** Every connection, proven or not, to end on close. */
	const connections = new Set<net.Socket>();
	const server = net.createServer((client) => {
		connections.add(client);
		client.unref();
		client.on("error", () => {});
		client.on("close", () => {
			connections.delete(client);
			clients.delete(client);
		});
		if (handshake) {
			handshake(client, () => join(client));
		} else {
			join(client);
		}
	});
	server.on("error", (error) =>
		log(`[tatzeroko] typings channel: ${error.message}`),
	);
	server.listen(path, () => {
		if (!isPipe) {
			fs.chmodSync(path, 0o600);
		}
	});
	server.unref();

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
			for (const client of connections) {
				client.destroy();
			}
			server.close();
			remove();
			process.off("exit", remove);
		},
	};
};
