/**
 * The plugin's end of the typings channel: finds the servers of a session,
 * keeps what each sent last, and hands on one set of projects.
 */
import * as net from "node:net";
import { comparable, type ProjectTypings } from "../virtual-files";
import {
	type ChannelFolder,
	type ChannelOptions,
	decodeMessage,
	isOwnSocket,
	MAX_MESSAGE_LENGTH,
	openChannelFolder,
	proveToServer,
	removeIfDead,
} from "./protocol";

/** How often new servers are looked for. */
const POLL_MS = 500;

/** A server that sent declarations, running or not. */
type Server = {
	projects: ReadonlyArray<ProjectTypings>;
	/** Order of arrival, so that the latest set of a project wins. */
	received: number;
	isClosed: boolean;
};

export type Subscriber = {
	/** Stops looking for servers and leaves the ones connected. */
	readonly close: () => void;
};

export type SubscriberHost = {
	/** Takes every project's declarations, whenever they change. */
	readonly onProjects: (projects: ReadonlyArray<ProjectTypings>) => void;
	readonly log: (message: string) => void;
};

/**
 * Connects to the session's servers, now and as they start. A stopped server's
 * declarations stay until a running one sends its own, so that types do not
 * vanish while it restarts.
 *
 * Undefined where the channel cannot be kept private.
 */
export const createSubscriber = (
	options: ChannelOptions,
	{ onProjects, log }: SubscriberHost,
): Subscriber | undefined => {
	const folder: ChannelFolder | undefined = openChannelFolder(options);
	if (!folder) {
		log(
			"[tatzeroko] typings channel: no private endpoint (Windows needs a secret); off",
		);
		return undefined;
	}

	const connections = new Map<string, net.Socket>();
	/**
	 * Endpoints not tried again: servers of another version or without the
	 * secret, and pipes that have closed, whose name another may have taken.
	 */
	const refused = new Set<string>();
	const servers = new Set<Server>();
	let received = 0;

	const publish = () => {
		const projects = new Map(
			[...servers]
				.sort((first, second) => first.received - second.received)
				.flatMap((server) =>
					server.projects.map(
						(project) => [comparable(project.root), project] as const,
					),
				),
		);
		onProjects(
			[...projects.values()].sort((first, second) =>
				first.root < second.root ? -1 : 1,
			),
		);
	};

	/** Forgets stopped servers once a running one has spoken. */
	const retire = () => {
		if (![...servers].some((server) => !server.isClosed)) {
			return false;
		}
		let isRetired = false;
		for (const server of servers) {
			if (server.isClosed) {
				servers.delete(server);
				isRetired = true;
			}
		}
		return isRetired;
	};

	const connect = (path: string) => {
		const server: Server = { projects: [], received: 0, isClosed: false };
		let pending: string[] = [];
		let pendingLength = 0;

		const socket = net.connect(path);
		connections.set(path, socket);
		socket.unref();

		const take = (line: string) => {
			const message = decodeMessage(line);
			if (!message) {
				log("[tatzeroko] typings channel: unreadable message");
				return;
			}
			if ("unsupportedVersion" in message) {
				log(
					`[tatzeroko] typings channel: the server speaks version ${message.unsupportedVersion}; update both packages`,
				);
				refused.add(path);
				socket.destroy();
				return;
			}
			server.projects = message.projects;
			server.received = ++received;
			servers.add(server);
			retire();
			publish();
		};

		const read = (data: string) => {
			const lines = data.split("\n");
			if (lines.length > 1) {
				lines[0] = pending.join("") + lines[0];
				pending = [];
				pendingLength = 0;
			}
			const rest = lines.pop() ?? "";
			pending.push(rest);
			pendingLength += rest.length;
			if (pendingLength > MAX_MESSAGE_LENGTH) {
				socket.destroy();
				return;
			}
			// Each message replaces the one before it.
			const latest = lines.at(-1);
			if (latest !== undefined) {
				take(latest);
			}
		};
		if (folder.secret === undefined) {
			socket.setEncoding("utf8");
			socket.on("data", read);
		} else {
			proveToServer(
				socket,
				{ secret: folder.secret, endpoint: path },
				{
					onProven: () => {
						socket.on("data", read);
					},
					onImpostor: () => {
						log("[tatzeroko] typings channel: a server without the secret");
						refused.add(path);
					},
				},
			);
		}
		socket.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNREFUSED") {
				removeIfDead(path);
			}
		});
		socket.on("close", () => {
			connections.delete(path);
			// Every new server has a new name. Only a server that sent something is
			// given up: one may drop this end before accepting its proof.
			if (folder.secret !== undefined && server.received > 0) {
				refused.add(path);
			}
			server.isClosed = true;
			if (retire()) {
				publish();
			}
		});
	};

	const discover = () => {
		for (const path of folder.sockets()) {
			if (
				!connections.has(path) &&
				!refused.has(path) &&
				(folder.secret !== undefined || isOwnSocket(path))
			) {
				connect(path);
			}
		}
	};

	discover();
	const timer = setInterval(discover, POLL_MS);
	timer.unref();

	return {
		close: () => {
			clearInterval(timer);
			for (const socket of connections.values()) {
				socket.destroy();
			}
		},
	};
};
