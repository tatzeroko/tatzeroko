/**
 * The typings channel: how the language server hands its declarations to the
 * TypeScript plugin in editors that cannot call `configurePlugin`.
 *
 * The server listens on a Unix socket named after a session and its process
 * id. A plugin given the same session connects and reads one JSON message per
 * line, each with every project's declarations; it sends nothing. The latest
 * message is sent on connecting, so either side may start or restart first.
 *
 * Declarations cross the socket in memory. The only thing on disk is the
 * socket, in a folder of the user's own, outside every workspace. Any process
 * of the same user can connect, as it can read the workspace the declarations
 * come from.
 *
 * This module is the contract's one definition: the plugin runs it, and the
 * language server bundles it. It has no dependencies, as the plugin has none.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { ProjectTypings } from "../virtual-files";

/** Changes when a message's meaning does; both sides refuse other versions. */
export const CHANNEL_VERSION = 1;

/** Names the channel in each message. */
const CHANNEL_NAME = "tatzeroko/typings";

/** A longer message is neither sent nor kept. */
export const MAX_MESSAGE_LENGTH = 128 * 1024 * 1024;

/** What the server and the plugin are both given to find each other. */
export type ChannelOptions = {
	/**
	 * Names one editor's work on one workspace, so that other editors, windows
	 * and workspaces of the same user are not connected to it.
	 */
	readonly session: string;
	/** Folder of the sockets; a folder of the user's own under `/tmp` if absent. */
	readonly directory?: string;
};

/** The folder of the sockets, and what a session's names begin with. */
export type ChannelFolder = {
	readonly path: string;
	/** Where a server process of this session listens. */
	readonly socketOf: (processId: number) => string;
	/** The sockets of this session's servers, live or left behind. */
	readonly sockets: () => string[];
};

const SOCKET_PATTERN = /\.(\d+)\.sock$/;

/**
 * Creates the socket folder where it is missing. Undefined where the channel
 * cannot be kept private: on Windows, whose named pipes have no folder to
 * keep other users out of, and where the folder is a link, another user's or
 * open to others.
 */
export const openChannelFolder = ({
	session,
	directory,
}: ChannelOptions): ChannelFolder | undefined => {
	const user = process.getuid?.();
	if (process.platform === "win32" || user === undefined || session === "") {
		return undefined;
	}
	// Not os.tmpdir(): an editor may give each process a different TMPDIR.
	const path = directory ?? `/tmp/tatzeroko-${user}`;
	try {
		fs.mkdirSync(path, { mode: 0o700 });
	} catch {
		// It exists, or cannot be made: what is there decides below.
	}
	try {
		const stat = fs.lstatSync(path);
		if (!stat.isDirectory() || stat.uid !== user || (stat.mode & 0o077) !== 0) {
			return undefined;
		}
	} catch {
		return undefined;
	}

	// Short, as a socket's whole path has about 100 bytes.
	const prefix = createHash("sha256")
		.update(session)
		.digest("hex")
		.slice(0, 16);

	return {
		path,
		socketOf: (processId) => `${path}/${prefix}.${processId}.sock`,
		sockets: () =>
			list(path).filter((file) => file.startsWith(`${path}/${prefix}.`)),
	};
};

const list = (directory: string): string[] => {
	try {
		return fs
			.readdirSync(directory)
			.filter((name) => SOCKET_PATTERN.test(name))
			.map((name) => `${directory}/${name}`);
	} catch {
		return [];
	}
};

/** Whether a path is a socket this user created, not a link to one. */
export const isOwnSocket = (path: string): boolean => {
	try {
		const stat = fs.lstatSync(path);
		return stat.isSocket() && stat.uid === process.getuid?.();
	} catch {
		return false;
	}
};

/** Removes the socket of a server that was killed; a live one's stays. */
export const removeIfDead = (socket: string): void => {
	const processId = Number(SOCKET_PATTERN.exec(socket)?.[1]);
	if (!processId) {
		return;
	}
	try {
		process.kill(processId, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			fs.rmSync(socket, { force: true });
		}
	}
};

/** Removes what killed servers of any session left in the folder. */
export const removeDeadSockets = (folder: ChannelFolder): void => {
	for (const socket of list(folder.path)) {
		removeIfDead(socket);
	}
};

/** One line holding every project's declarations. */
export const encodeMessage = (
	projects: ReadonlyArray<ProjectTypings>,
): string =>
	`${JSON.stringify({ channel: CHANNEL_NAME, version: CHANNEL_VERSION, projects })}\n`;

/** What a line holds; undefined where it is not a message of this channel. */
export type Message =
	| { readonly projects: ReadonlyArray<ProjectTypings> }
	| { readonly unsupportedVersion: unknown };

export const decodeMessage = (line: string): Message | undefined => {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || value.channel !== CHANNEL_NAME) {
		return undefined;
	}
	if (value.version !== CHANNEL_VERSION) {
		return { unsupportedVersion: value.version };
	}
	const { projects } = value;
	return Array.isArray(projects) && projects.every(isProjectTypings)
		? { projects }
		: undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringRecord = (value: unknown): boolean =>
	isRecord(value) &&
	Object.values(value).every((entry) => typeof entry === "string");

const isProjectTypings = (value: unknown): value is ProjectTypings =>
	isRecord(value) &&
	typeof value.root === "string" &&
	isStringRecord(value.modules) &&
	isStringRecord(value.files);
