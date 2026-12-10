import { type ChildProcess, fork } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSchemaSnapshot } from "../src/connected/schema-reader";
import type { SyncMessage, SyncResult } from "../src/org-sync";
import { fakeOrg, ORG, USER } from "./org-fake";

/** The built sync process, as the extension forks it. */
const SYNC_PROCESS = path.join(__dirname, "../bin/org-sync.js");
const BUNDLE = path.join(__dirname, "../dist/org-sync.js");

let folder: string;
let server: http.Server;
let org: ReturnType<typeof fakeOrg>;
/** Answers wait until this resolves, so a test can act while a sync runs. */
let gate: Promise<void>;

beforeEach(async () => {
	expect(fs.existsSync(BUNDLE), "build the language server first").toBe(true);
	folder = fs.mkdtempSync(path.join(os.tmpdir(), "tz-org-sync-process-"));
	org = fakeOrg();
	gate = Promise.resolve();
	server = http.createServer(async (request, response) => {
		await gate;
		const answer = await org.fetch(`http://127.0.0.1${request.url}`, {
			headers: request.headers as Record<string, string>,
		});
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(await answer.text());
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	org.instanceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	writeFakeCli();
});

afterEach(async () => {
	await new Promise((done) => server.close(done));
	fs.rmSync(folder, { recursive: true, force: true });
});

/**
 * An `sf` first on the PATH that answers `org display` for alias `dev` with
 * the fake org's session, as the real CLI's JSON does.
 */
function writeFakeCli() {
	const bin = path.join(folder, "bin");
	fs.mkdirSync(bin);
	const answer = JSON.stringify({
		status: 0,
		result: {
			id: `${ORG}AAA`,
			accessToken: org.token,
			instanceUrl: org.instanceUrl,
		},
	});
	const script = path.join(bin, "sf.js");
	fs.writeFileSync(
		script,
		`const args = process.argv.slice(2);
if (args.join(" ") !== "org display --target-org dev --json") { process.exit(3); }
process.stdout.write(${JSON.stringify(answer)});
`,
	);
	fs.writeFileSync(
		path.join(bin, "sf"),
		`#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(bin, "sf.cmd"),
		`@"${process.execPath}" "${script}" %*\r\n`,
	);
}

/** Forks the sync process with the fake CLI first on its PATH. */
function startSync(): {
	child: ChildProcess;
	messages: SyncMessage[];
	result: Promise<SyncResult>;
	exited: Promise<number | null>;
} {
	const child = fork(SYNC_PROCESS, [], {
		env: {
			...process.env,
			PATH: `${path.join(folder, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
		},
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const messages: SyncMessage[] = [];
	const result = new Promise<SyncResult>((resolve) => {
		child.on("message", (message: SyncMessage) => {
			messages.push(message);
			if (message.kind === "result") {
				resolve(message.result);
			}
		});
	});
	const exited = new Promise<number | null>((resolve) =>
		child.on("exit", resolve),
	);
	child.send({
		kind: "start",
		request: { cacheRoot: path.join(folder, "cache"), alias: "dev" },
	});
	return { child, messages, result, exited };
}

describe("the org sync process", () => {
	it("syncs over IPC, reports progress, and exits", async () => {
		const { messages, result, exited } = startSync();

		expect(await result).toMatchObject({
			state: "complete",
			orgId: ORG,
			userId: USER,
			objects: 2,
		});
		expect(await exited).toBe(0);
		expect(messages.map((message) => message.kind)).toContain("progress");
		const snapshot = await readSchemaSnapshot(path.join(folder, "cache"), {
			orgId: ORG,
			userId: USER,
		});
		expect(snapshot.value?.objects.map((object) => object.name)).toEqual([
			"Invoice__c",
			"Setting__mdt",
		]);
	}, 30_000);

	it("stops on cancel and keeps the snapshot it had", async () => {
		await startSync().result;
		const cache = path.join(folder, "cache");
		const before = fs.readdirSync(cache, { recursive: true }).sort();
		const pointer = fs.readFileSync(
			path.join(cache, `orgs/${ORG}/${USER}/schema/current.json`),
			"utf8",
		);

		let release = () => {};
		gate = new Promise((done) => {
			release = done;
		});
		const { child, result, exited } = startSync();
		// Cancel once the process is waiting on the org.
		await new Promise<void>((done) => server.once("request", () => done()));
		child.send({ kind: "cancel" });
		const outcome = await result;
		release();

		expect(outcome.state).toBe("cancelled");
		expect(await exited).toBe(0);
		expect(fs.readdirSync(cache, { recursive: true }).sort()).toEqual(before);
		expect(
			fs.readFileSync(
				path.join(cache, `orgs/${ORG}/${USER}/schema/current.json`),
				"utf8",
			),
		).toBe(pointer);
	}, 30_000);
});
