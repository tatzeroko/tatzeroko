import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	decodeMessage,
	encodeMessage,
	openChannelFolder,
	removeDeadSockets,
} from "../src/channel/protocol";
import { createSubscriber, type Subscriber } from "../src/channel/subscriber";
import type { ProjectTypings } from "../src/virtual-files";

const project = (root: string, text = "a"): ProjectTypings => ({
	root,
	modules: { "c/a": `${root}/a.js` },
	files: { [`${root}/.tatzeroko-virtual/a.d.ts`]: text },
});

const until = async (probe: () => boolean, what: string) => {
	const end = Date.now() + 5000;
	while (!probe()) {
		if (Date.now() > end) {
			throw new Error(`timed out: ${what}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

describe.skipIf(process.platform === "win32")("typings channel", () => {
	let directory: string;
	const servers: net.Server[] = [];
	const clients = new Set<net.Socket>();
	let subscriber: Subscriber | undefined;

	beforeEach(() => {
		// A short path: a socket's has about 100 bytes, and TMPDIR's is long.
		directory = fs.mkdtempSync("/tmp/tz-ch-");
	});
	afterEach(() => {
		subscriber?.close();
		for (const server of servers.splice(0)) {
			server.close();
		}
		for (const client of clients) {
			client.destroy();
		}
		fs.rmSync(directory, { recursive: true, force: true });
	});

	const folderOf = (session: string) => {
		const folder = openChannelFolder({ session, directory });
		if (!folder) {
			throw new Error("no channel folder");
		}
		return folder;
	};

	/** A server of a session, under a process id that is this test's. */
	const serve = (session: string, id: number, message: string) =>
		new Promise<{ send: (next: string) => void; stop: () => void }>(
			(resolve) => {
				const own = new Set<net.Socket>();
				const server = net.createServer((client) => {
					own.add(client);
					clients.add(client);
					client.on("error", () => {});
					client.write(message);
				});
				servers.push(server);
				server.listen(folderOf(session).socketOf(id), () =>
					resolve({
						send: (next) => {
							for (const client of own) {
								client.write(next);
							}
						},
						stop: () => {
							server.close();
							for (const client of own) {
								client.destroy();
							}
						},
					}),
				);
			},
		);

	const subscribe = (session: string) => {
		const seen: string[][] = [];
		const logs: string[] = [];
		subscriber = createSubscriber(
			{ session, directory },
			{
				onProjects: (projects) =>
					seen.push(
						projects.map(
							({ root, files }) => `${root}:${Object.values(files)}`,
						),
					),
				log: (message) => logs.push(message),
			},
		);
		return { seen, logs, latest: () => seen.at(-1)?.join(" ") };
	};

	it("creates a folder only its user can enter, and refuses any other", () => {
		const made = path.join(directory, "made");
		expect(openChannelFolder({ session: "s", directory: made })).toBeDefined();
		expect(fs.statSync(made).mode & 0o777).toBe(0o700);

		fs.chmodSync(made, 0o755);
		expect(openChannelFolder({ session: "s", directory: made })).toBe(
			undefined,
		);

		const link = path.join(directory, "link");
		fs.chmodSync(made, 0o700);
		fs.symlinkSync(made, link);
		expect(openChannelFolder({ session: "s", directory: link })).toBe(
			undefined,
		);
		expect(
			openChannelFolder({ session: "s", directory: `${link}/` }),
		).toBeUndefined();
		expect(openChannelFolder({ session: "", directory })).toBe(undefined);
	});

	it("reads only its own messages, of its version and shape", () => {
		const line = encodeMessage([project("/w")]).trimEnd();
		expect(decodeMessage(line)).toEqual({ projects: [project("/w")] });
		expect(decodeMessage(line.replace('"version":1', '"version":2'))).toEqual({
			unsupportedVersion: 2,
		});
		for (const bad of [
			"nonsense",
			"{}",
			line.replace("tatzeroko/typings", "other"),
			line.replace('"root":"/w"', '"root":1'),
			line.replace('"c/a":"/w/a.js"', '"c/a":{}'),
		]) {
			expect(decodeMessage(bad), bad).toBe(undefined);
		}
	});

	it("never sweeps ordinary files, links or unrelated sockets", async () => {
		const folder = folderOf("s");
		const dead = 2147483647;
		const file = folder.socketOf(dead);
		const link = folder.socketOf(dead - 1);
		const unrelated = path.join(directory, `other.${dead}.sock`);
		fs.writeFileSync(file, "keep");
		fs.symlinkSync(file, link);
		const server = net.createServer();
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(unrelated, resolve));

		removeDeadSockets(folder);
		expect(fs.readFileSync(file, "utf8")).toBe("keep");
		expect(fs.readlinkSync(link)).toBe(file);
		expect(fs.lstatSync(unrelated).isSocket()).toBe(true);
	});

	it("rejects relative paths and paths that cannot fit a Unix socket", () => {
		for (const name of ["relative", path.join(directory, "ø".repeat(55))]) {
			expect(
				openChannelFolder({ session: "s", directory: name }),
			).toBeUndefined();
			expect(fs.existsSync(name)).toBe(false);
		}
	});

	it("connects to its own session only", async () => {
		await serve("mine", 1, encodeMessage([project("/w")]));
		await serve("theirs", 2, encodeMessage([project("/other")]));
		const { seen, latest } = subscribe("mine");
		await until(() => seen.length > 0, "typings");
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(latest()).toBe("/w:a");
	});

	it("takes each new set, keeps a stopped server's and replaces it with its successor's", async () => {
		const first = await serve(
			"s",
			1,
			encodeMessage([project("/w"), project("/x")]),
		);
		const { seen, latest } = subscribe("s");
		await until(() => latest() === "/w:a /x:a", "first set");
		// Split across writes, as a large message is.
		const next = encodeMessage([project("/w", "b"), project("/x")]);
		first.send(next.slice(0, 20));
		first.send(next.slice(20));
		await until(() => latest() === "/w:b /x:a", "second set");

		first.stop();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(latest()).toBe("/w:b /x:a");

		const count = seen.length;
		await serve("s", 2, encodeMessage([project("/w", "c")]));
		await until(() => seen.length > count, "successor");
		expect(latest()).toBe("/w:c");
	});

	it("takes the latest set of a Windows project written in another case", async () => {
		const sets: ReadonlyArray<ProjectTypings>[] = [];
		await serve("s", 1, encodeMessage([project("c:/W")]));
		subscriber = createSubscriber(
			{ session: "s", directory },
			{ onProjects: (projects) => sets.push(projects), log: () => {} },
		);
		await until(() => sets.length > 0, "the first set");
		await serve("s", 2, encodeMessage([project("c:/w", "b")]));
		await until(
			() => sets.at(-1)?.[0].root === "c:/w",
			"the second server's set",
		);
		expect(sets.at(-1)).toEqual([project("c:/w", "b")]);
	});

	it("leaves a server of another version, once, and says why", async () => {
		await serve(
			"s",
			1,
			encodeMessage([project("/w")]).replace('"version":1', '"version":9'),
		);
		const { seen, logs } = subscribe("s");
		await until(() => logs.length > 0, "log");
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(logs).toEqual([expect.stringContaining("version 9")]);
		expect(seen).toEqual([]);
	});

	it("removes the socket a killed server left, and leaves a live one", async () => {
		const folder = folderOf("s");
		await serve("s", process.pid, "");
		// A process that listens and is killed.
		const dead = spawn(process.execPath, [
			"-e",
			`require("node:net").createServer().listen(process.argv[1] + "." + process.pid + ".sock", () => console.log("up"))`,
			folder.socketOf(0).replace(/\.0\.sock$/, ""),
		]);
		await new Promise((resolve) => dead.stdout.once("data", resolve));
		const exited = new Promise((resolve) => dead.once("exit", resolve));
		dead.kill("SIGKILL");
		await exited;
		expect(folder.sockets()).toHaveLength(2);
		removeDeadSockets(folder);
		expect(folder.sockets()).toEqual([folder.socketOf(process.pid)]);
	});
});

describe("the typings channel on Windows", () => {
	// A named pipe cannot be kept to one user from Node, so there is no channel.
	it("stays off", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (process.platform !== "win32") {
			Object.defineProperty(process, "platform", { value: "win32" });
		}
		try {
			expect(openChannelFolder({ session: "s" })).toBeUndefined();
			expect(
				createSubscriber(
					{ session: "s" },
					{ onProjects: () => {}, log: () => {} },
				),
			).toBeUndefined();
		} finally {
			Object.defineProperty(
				process,
				"platform",
				platform as PropertyDescriptor,
			);
		}
	});
});
