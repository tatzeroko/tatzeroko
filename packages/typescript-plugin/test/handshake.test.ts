/**
 * The handshake that guards named pipes, over a Unix socket too, and on
 * Windows the pipes themselves.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createServerHandshake,
	MAX_PENDING,
	proveToServer,
	sign,
} from "../src/channel/handshake";
import {
	encodeMessage,
	openChannelFolder,
	pipeFolder,
} from "../src/channel/protocol";
import { createSubscriber, type Subscriber } from "../src/channel/subscriber";

const secret = randomBytes(32).toString("hex");
const other = randomBytes(32).toString("hex");

const until = async (probe: () => boolean, what: string) => {
	const end = Date.now() + 5000;
	while (!probe()) {
		if (Date.now() > end) {
			throw new Error(`timed out: ${what}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
let directory: string;

beforeEach(() => {
	directory = process.platform === "win32" ? "" : fs.mkdtempSync("/tmp/tz-hs-");
});
afterEach(() => {
	for (const socket of sockets.splice(0)) {
		socket.destroy();
	}
	for (const server of servers.splice(0)) {
		server.close();
	}
	if (directory) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

const newEndpoint = () =>
	directory
		? `${directory}/${randomBytes(4).toString("hex")}.sock`
		: `\\\\.\\pipe\\tz-test-${randomBytes(8).toString("hex")}`;

const listen = async (
	onConnection: (socket: net.Socket) => void,
	endpoint = newEndpoint(),
) => {
	const server = net.createServer((socket) => {
		sockets.push(socket);
		socket.on("error", () => {});
		onConnection(socket);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(endpoint, resolve));
	return endpoint;
};

/** A peer, everything it was sent, and whether it was cut off. */
const connect = (endpoint: string) => {
	const socket = net.connect(endpoint);
	sockets.push(socket);
	socket.on("error", () => {});
	const peer = { socket, received: "", isClosed: false };
	socket.on("data", (data) => {
		peer.received += data;
	});
	socket.on("close", () => {
		peer.isClosed = true;
	});
	return peer;
};

/** A server that sends a marker to whoever proves the secret. */
const guarded = async (
	key: string,
	options: { boundTo?: string; timeout?: number } = {},
) => {
	const endpoint = newEndpoint();
	const { boundTo = endpoint, timeout = 5000 } = options;
	const handshake = createServerHandshake(
		{ secret: key, endpoint: boundTo },
		timeout,
	);
	const state = { endpoint, proven: 0 };
	await listen(
		(socket) =>
			handshake(socket, () => {
				state.proven++;
				socket.write("declarations\n");
			}),
		endpoint,
	);
	return state;
};

/** The plugin's side, with its own key. */
const prove = (
	endpoint: string,
	key: string,
	{ boundTo = endpoint, timeout = 5000 } = {},
) => {
	const socket = net.connect(endpoint);
	sockets.push(socket);
	socket.on("error", () => {});
	const state = { data: "", isImpostor: false, isClosed: false };
	socket.on("close", () => {
		state.isClosed = true;
	});
	proveToServer(
		socket,
		{ secret: key, endpoint: boundTo },
		{
			onProven: () =>
				socket.on("data", (data) => {
					state.data += data;
				}),
			onImpostor: () => {
				state.isImpostor = true;
			},
		},
		timeout,
	);
	return state;
};

describe("the handshake", () => {
	it("lets two ends with the same secret talk", async () => {
		const server = await guarded(secret);
		const client = prove(server.endpoint, secret);
		await until(() => client.data === "declarations\n", "data");
		expect(server.proven).toBe(1);
	});

	it("gives nothing to, and takes nothing from, another secret", async () => {
		const server = await guarded(secret);
		const client = prove(server.endpoint, other);
		await until(() => client.isClosed, "close");
		expect(client).toMatchObject({ isImpostor: true, data: "" });
		expect(server.proven).toBe(0);
	});

	it("refuses a proof made for another endpoint, as a relay would pass on", async () => {
		const server = await guarded(secret);
		const client = prove(server.endpoint, secret, { boundTo: "elsewhere" });
		await until(() => client.isClosed, "close");
		expect(server.proven).toBe(0);
		expect(client.isImpostor).toBe(true);
	});

	it("refuses a server's own proof reflected back and a replayed one", async () => {
		const server = await guarded(secret);
		const first = connect(server.endpoint);
		const hello = `${JSON.stringify({ nonce: "a".repeat(64) })}\n`;
		first.socket.write(hello);
		await until(() => first.received.includes("\n"), "challenge");
		const challenge = JSON.parse(first.received);
		first.socket.write(`${JSON.stringify({ proof: challenge.proof })}\n`);
		await until(() => first.isClosed, "reflection");

		// A proof that was right for an earlier nonce of the server.
		const proof = sign(
			secret,
			"client",
			server.endpoint,
			"a".repeat(64),
			challenge.nonce,
		);
		const second = connect(server.endpoint);
		second.socket.write(hello);
		await until(() => second.received.includes("\n"), "challenge");
		second.socket.write(`${JSON.stringify({ proof })}\n`);
		await until(() => second.isClosed, "replay");
		expect(server.proven).toBe(0);
	});

	it("never sends the secret", async () => {
		const server = await guarded(secret);
		const peer = connect(server.endpoint);
		peer.socket.write(`${JSON.stringify({ nonce: "a".repeat(64) })}\n`);
		await until(() => peer.received.includes("\n"), "challenge");
		expect(peer.received).not.toContain(secret);
		expect(Object.keys(JSON.parse(peer.received))).toEqual(["nonce", "proof"]);
	});

	it("says nothing first and cuts off what is not the handshake", async () => {
		const server = await guarded(secret);
		const silent = connect(server.endpoint);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(silent.received).toBe("");
		for (const bad of [
			"nonsense\n",
			"null\n",
			'{"nonce":"short"}\n',
			'{"proof":"x"}\n',
			`${JSON.stringify({ nonce: "a".repeat(64) })}\nmore\n`,
			"x".repeat(300),
		]) {
			const peer = connect(server.endpoint);
			peer.socket.write(bad);
			await until(() => peer.isClosed, bad.slice(0, 20));
			expect(peer.received, bad).toBe("");
		}
	});

	it("gives up on a peer that is too slow, on either side", async () => {
		const server = await guarded(secret, { timeout: 100 });
		const peer = connect(server.endpoint);
		await until(() => peer.isClosed, "server's deadline");

		const mute = await listen(() => {});
		const client = prove(mute, secret, { timeout: 100 });
		await until(() => client.isClosed, "client's deadline");
		expect(client.data).toBe("");
	});

	it("drops the oldest waiting connection, not a new plugin", async () => {
		const server = await guarded(secret);
		const waiting: Array<ReturnType<typeof connect>> = [];
		for (let index = 0; index < MAX_PENDING; index++) {
			const peer = connect(server.endpoint);
			await new Promise((resolve) => peer.socket.once("connect", resolve));
			waiting.push(peer);
		}
		const client = prove(server.endpoint, secret);
		await until(() => client.data !== "", "data");
		await until(() => waiting[0].isClosed, "oldest");
		expect(waiting.at(-1)?.isClosed).toBe(false);
	});
});

describe("a session's pipe names", () => {
	const own = pipeFolder("s", secret, () => []);
	const name = own.socketOf(1).slice("\\\\.\\pipe\\".length);

	it("is good only with the session, the secret and its own proof", () => {
		const found = (session: string, key: string, names: string[]) =>
			pipeFolder(session, key, () => names).sockets();
		expect(found("s", secret, [name])).toEqual([`\\\\.\\pipe\\${name}`]);
		expect(found("t", secret, [name])).toEqual([]);
		expect(found("s", other, [name])).toEqual([]);
		const forged = name.replace(/-1-/, "-2-");
		const tampered = `${name.slice(0, -1)}${name.endsWith("0") ? "1" : "0"}`;
		expect(found("s", secret, [forged, tampered, "chrome.1", ""])).toEqual([]);
	});

	it("differs for every server and does not hold the secret", () => {
		expect(own.socketOf(1)).not.toBe(own.socketOf(1));
		expect(name).not.toContain(secret.slice(0, 16));
		// A plain hash of the session would let anyone confirm a guessed path.
		expect(name).not.toContain(
			createHash("sha256").update("s").digest("hex").slice(0, 16),
		);
		// The longest name a pipe may have.
		expect(own.socketOf(4294967295).length).toBeLessThanOrEqual(256);
	});
});

describe.runIf(process.platform === "win32")("named pipes", () => {
	const session = "test: an editor's work på C:\\Brukere\\Bjørn Ås";
	let subscriber: Subscriber | undefined;
	afterEach(() => subscriber?.close());

	const project = {
		root: "c:/w",
		modules: {},
		files: {},
	};

	const serve = async (key: string, endpoint?: string) => {
		const folder = pipeFolder(session, key);
		const path = endpoint ?? folder.socketOf(process.pid);
		const handshake = createServerHandshake({ secret: key, endpoint: path });
		const state = { path, connections: 0 };
		await listen((socket) => {
			state.connections++;
			handshake(socket, () => socket.write(encodeMessage([project])));
		}, path);
		return state;
	};

	const subscribe = () => {
		const seen: number[] = [];
		const logs: string[] = [];
		subscriber = createSubscriber(
			{ session, secret },
			{
				onProjects: (projects) => seen.push(projects.length),
				log: (message) => logs.push(message),
			},
		);
		return { seen, logs };
	};

	it("stay off without a secret that is long enough", () => {
		expect(openChannelFolder({ session })).toBeUndefined();
		expect(
			openChannelFolder({ session, secret: "x".repeat(31) }),
		).toBeUndefined();
		expect(openChannelFolder({ session, secret })).toBeDefined();
	});

	it("are found by their session, and no made-up name is opened", async () => {
		const real = await serve(secret);
		const stranger = await serve(other);
		const squatter = await serve(
			secret,
			`${real.path.slice(0, -64)}${"0".repeat(64)}`,
		);
		const { seen, logs } = subscribe();
		await until(() => seen.length > 0, "typings");
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect([real, stranger, squatter].map((s) => s.connections)).toEqual([
			1, 0, 0,
		]);
		expect(logs).toEqual([]);
	});

	it("are not opened again once closed, and a successor's is", async () => {
		const first = await serve(secret);
		const { seen } = subscribe();
		await until(() => seen.length === 1, "first");
		const server = servers.pop();
		server?.close();
		for (const socket of sockets.splice(0)) {
			socket.destroy();
		}
		await new Promise((resolve) => setTimeout(resolve, 700));
		// Another takes the name the first server had.
		const reused = await serve(secret, first.path);
		await new Promise((resolve) => setTimeout(resolve, 1200));
		expect(reused.connections).toBe(0);

		const next = await serve(secret);
		await until(() => seen.length === 2, "successor");
		expect(next.connections).toBe(1);
	});

	it("are tried again when a server drops them before sending", async () => {
		const path = pipeFolder(session, secret).socketOf(process.pid);
		const handshake = createServerHandshake({ secret, endpoint: path });
		let connections = 0;
		await listen((socket) => {
			// The first connection is cut off once the plugin has sent its proof.
			const isFirst = ++connections === 1;
			handshake(socket, () => {
				if (isFirst) {
					socket.destroy();
				} else {
					socket.write(encodeMessage([project]));
				}
			});
		}, path);
		const { seen } = subscribe();
		await until(() => seen.length === 1, "typings");
		expect(connections).toBe(2);
	});

	it("give no declarations from a server without the secret", async () => {
		// A real name, taken over by a server that cannot prove anything.
		const path = pipeFolder(session, secret).socketOf(process.pid);
		await serve(other, path);
		const { seen, logs } = subscribe();
		await until(() => logs.length > 0, "log");
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(logs).toEqual([expect.stringContaining("without the secret")]);
		expect(seen).toEqual([]);
	});
});
