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
 * On Windows the server listens on a named pipe, which other users can open.
 * There both sides are also given a secret, and each proves it has it
 * (`handshake.ts`) before the server sends and the plugin reads anything. The
 * pipe's name carries a proof too, so that a plugin does not even open a pipe
 * that another made up.
 *
 * This module is the contract's one definition: the plugin runs it, and the
 * language server bundles it. It has no dependencies, as the plugin has none.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute } from "node:path";
import type { ProjectTypings } from "../virtual-files";
import { isSame, MIN_SECRET_LENGTH, sign } from "./handshake";

export {
	createServerHandshake,
	MIN_SECRET_LENGTH,
	proveToServer,
} from "./handshake";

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
	/** Absolute private socket directory outside the workspace. Defaults under `/tmp`. */
	readonly directory?: string;
	/**
	 * Needed on Windows, ignored elsewhere: at least 32 characters from a
	 * cryptographic random generator, the same for both sides, and kept from
	 * other users and out of the workspace.
	 */
	readonly secret?: string;
};

/** Where a session's sockets or pipes are. */
export type ChannelFolder = {
	readonly path: string;
	/** Where a server process of this session listens. */
	readonly socketOf: (processId: number) => string;
	/** The sockets of this session's servers, live or left behind. */
	readonly sockets: () => string[];
	/**
	 * Set for named pipes, which have no owner to check: both ends must prove
	 * they have it.
	 */
	readonly secret?: string;
};

const SOCKET_PATTERN = /(?:^|\/)[a-f0-9]{16}\.([1-9]\d{0,9})\.sock$/;

const PIPES = "\\\\.\\pipe\\";

/** A pipe's name after its session: process, instance and their proof. */
const PIPE_SUFFIX = /^([1-9]\d{0,9}-[a-f0-9]{16})-([a-f0-9]{64})$/;

/** Short, as a Unix socket's whole path has about 100 bytes. */
const hashOf = (session: string): string =>
	createHash("sha256").update(session).digest("hex").slice(0, 16);

/**
 * A session's named pipes. A name is good only with its proof of the secret,
 * so another user can copy a name once its server is gone, but not make one.
 */
export const pipeFolder = (
	session: string,
	secret: string,
	listPipes = () => fs.readdirSync(PIPES),
): ChannelFolder => {
	// Keyed: a session names a project's folder, and anyone can list the pipes,
	// so a plain hash of it would confirm a guessed path.
	const prefix = `tatzeroko-${sign(secret, "session", session).slice(0, 16)}-`;
	const tag = (name: string) => sign(secret, "pipe", name);
	return {
		path: PIPES,
		secret,
		socketOf: (processId) => {
			const name = `${prefix}${processId}-${randomBytes(8).toString("hex")}`;
			return `${PIPES}${name}-${tag(name)}`;
		},
		sockets: () => {
			let names: string[];
			try {
				names = listPipes();
			} catch {
				return [];
			}
			return names
				.filter((name) => {
					const [, instance, proof] =
						(name.startsWith(prefix) &&
							PIPE_SUFFIX.exec(name.slice(prefix.length))) ||
						[];
					return (
						instance !== undefined && isSame(proof, tag(prefix + instance))
					);
				})
				.map((name) => `${PIPES}${name}`);
		},
	};
};

// Leave room for the terminating NUL on Darwin and Linux.
const MAX_SOCKET_BYTES = process.platform === "linux" ? 107 : 103;

/**
 * Creates the socket folder where it is missing. Undefined where the channel
 * cannot be kept private: on Windows without a long enough secret, and where
 * the folder is a link, another user's or open to others.
 */
export const openChannelFolder = ({
	session,
	directory,
	secret,
}: ChannelOptions): ChannelFolder | undefined => {
	if (session === "") {
		return undefined;
	}
	if (process.platform === "win32") {
		return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH
			? pipeFolder(session, secret)
			: undefined;
	}
	const user = process.getuid?.();
	if (user === undefined) {
		return undefined;
	}
	// Not os.tmpdir(): an editor may give each process a different TMPDIR.
	// A trailing slash makes lstat follow a link to a directory.
	const path = directory?.replace(/\/+$/, "") ?? `/tmp/tatzeroko-${user}`;
	// Check before creating anything. Older Node releases can silently truncate
	// socket paths, losing the process id that distinguishes live endpoints.
	const longest = `${path}/0000000000000000.2147483647.sock`;
	if (
		!isAbsolute(path) ||
		path.includes("\0") ||
		Buffer.byteLength(longest) > MAX_SOCKET_BYTES
	) {
		return undefined;
	}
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

	const prefix = hashOf(session);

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
	if (!processId || !isOwnSocket(socket)) {
		return;
	}
	try {
		process.kill(processId, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			try {
				fs.rmSync(socket, { force: true });
			} catch {
				// Best effort only. A stale endpoint must not stop the next server.
			}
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
