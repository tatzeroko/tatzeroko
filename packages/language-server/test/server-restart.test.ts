import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SERVER = path.join(__dirname, "../bin/server.js");
const BUNDLE = path.join(__dirname, "../dist/index.js");
const WAIT_MS = 10_000;

type JsonRpcMessage = {
	readonly id?: number;
	readonly result?: unknown;
};

const initialize = (
	child: ChildProcessWithoutNullStreams,
): Promise<JsonRpcMessage> =>
	new Promise((resolve, reject) => {
		let buffer = Buffer.alloc(0);
		const timer = setTimeout(() => {
			child.stdout.off("data", onData);
			reject(new Error("language server did not initialize"));
		}, WAIT_MS);
		const onData = (chunk: Buffer): void => {
			buffer = Buffer.concat([buffer, chunk]);
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) {
				return;
			}
			const header = buffer.subarray(0, headerEnd).toString("ascii");
			const length = Number(header.match(/^Content-Length:\s*(\d+)$/im)?.[1]);
			if (!Number.isFinite(length)) {
				return;
			}
			const start = headerEnd + 4;
			if (buffer.length < start + length) {
				return;
			}
			clearTimeout(timer);
			child.stdout.off("data", onData);
			resolve(JSON.parse(buffer.subarray(start, start + length).toString()));
		};
		child.stdout.on("data", onData);
		send(child, 1, "initialize", {
			processId: process.pid,
			rootUri: null,
			workspaceFolders: [],
			capabilities: {},
			initializationOptions: {},
		});
	});

const send = (
	child: ChildProcessWithoutNullStreams,
	id: number | null,
	method: string,
	params: unknown,
): void => {
	const body = JSON.stringify({
		jsonrpc: "2.0",
		...(id === null ? {} : { id }),
		method,
		params,
	});
	child.stdin.write(
		`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
	);
};

const start = (): ChildProcessWithoutNullStreams =>
	spawn(process.execPath, [SERVER, "--stdio"], {
		stdio: ["pipe", "pipe", "pipe"],
	});

const exit = (child: ChildProcessWithoutNullStreams): Promise<number | null> =>
	new Promise((resolve) => child.once("exit", (code) => resolve(code)));

describe("language-server process restart", () => {
	let child: ChildProcessWithoutNullStreams | undefined;

	afterEach(() => {
		child?.kill("SIGKILL");
		child = undefined;
	});

	it(
		"recovers by starting a fresh server after an abrupt process loss",
		async () => {
			expect(fs.existsSync(BUNDLE), "build the language server first").toBe(
				true,
			);

			child = start();
			await expect(initialize(child)).resolves.toMatchObject({
				id: 1,
				result: expect.any(Object),
			});
			child.kill("SIGKILL");
			expect(await exit(child)).toBeNull();

			child = start();
			await expect(initialize(child)).resolves.toMatchObject({
				id: 1,
				result: expect.any(Object),
			});
			send(child, 2, "shutdown", null);
			send(child, null, "exit", null);
			expect(await exit(child)).toBe(0);
			child = undefined;
		},
		WAIT_MS * 3,
	);
});
