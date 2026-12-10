import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	readAliasIdentity,
	readSchemaSnapshot,
} from "../src/connected/schema-reader";
import { holdsCredential, redact } from "../src/org-sync/errors";
import { createCacheWriter } from "../src/org-sync/store";
import { type SyncRequest, syncSchema } from "../src/org-sync/sync";
import {
	type FakeObject,
	fakeCli,
	fakeOrg,
	ORG,
	OTHER_ORG,
	OTHER_USER,
	TOKEN,
	USER,
} from "./org-fake";

let cacheRoot: string;
beforeEach(() => {
	cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tz-org-sync-"));
});
afterEach(() => {
	fs.rmSync(cacheRoot, { recursive: true, force: true });
});

/** Every file under the cache root, with its text. */
function cacheFiles(): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (folder: string) => {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				walk(file);
			} else {
				files.set(
					path.relative(cacheRoot, file),
					fs.readFileSync(file, "utf8"),
				);
			}
		}
	};
	if (fs.existsSync(cacheRoot)) {
		walk(cacheRoot);
	}
	return files;
}

function setup(request: Partial<SyncRequest> = {}) {
	const org = fakeOrg();
	const cli = fakeCli(org);
	const sync = (more: Partial<SyncRequest> = {}, signal?: AbortSignal) =>
		syncSchema(
			{ cacheRoot, alias: "dev", objects: ["Account"], ...request, ...more },
			{
				run: cli.run,
				fetch: org.fetch,
				signal: signal ?? new AbortController().signal,
				concurrency: 1,
			},
		);
	const snapshot = async () =>
		(await readSchemaSnapshot(cacheRoot, { orgId: ORG, userId: USER })).value;
	return { org, cli, sync, snapshot };
}

describe("org schema sync", () => {
	it("commits the custom objects and the standard ones asked for, and binds the alias", async () => {
		const { org, sync, snapshot } = setup();
		const result = await sync();

		expect(result).toMatchObject({
			state: "complete",
			orgId: ORG,
			userId: USER,
			objects: 3,
			missingObjects: [],
		});
		const read = await snapshot();
		expect(read?.objects.map((object) => object.name)).toEqual([
			"Account",
			"Invoice__c",
			"Setting__mdt",
		]);
		expect(read?.origin).toMatchObject({
			isComplete: true,
			capturedAt: "2026-12-01T10:00:00.000Z",
		});
		expect(
			read?.objects
				.find((object) => object.name === "Invoice__c")
				?.fields.find((field) => field.name === "Account__c"),
		).toMatchObject({
			referenceTo: ["Account"],
			relationshipName: "Account__r",
		});
		expect((await readAliasIdentity(cacheRoot, "dev")).value).toEqual({
			orgId: ORG,
			userId: USER,
		});
		// Contact is standard and not asked for.
		expect(org.requests.map((request) => request.path)).not.toContain(
			"/services/data/v66.0/sobjects/Contact/describe",
		);
		expect(result.requests).toBe(org.requests.length);
	});

	it("sends the token only to the instance and writes it nowhere", async () => {
		const { org, sync } = setup();
		await sync();

		expect(
			org.requests.every(
				({ authorization }) => authorization === `Bearer ${TOKEN}`,
			),
		).toBe(true);
		for (const [file, text] of cacheFiles()) {
			expect(text, file).not.toContain("FAKE.session");
			expect(holdsCredential(text), file).toBe(false);
		}
	});

	it("confirms an unchanged schema with conditional requests", async () => {
		const { org, sync, snapshot } = setup();
		await sync();
		const before = await snapshot();
		org.tick();
		org.requests.length = 0;

		const result = await sync();

		expect(result.state).toBe("unchanged");
		const after = await snapshot();
		expect(after?.origin.file).toBe(before?.origin.file);
		expect(after?.origin.capturedAt).toBe("2026-12-01T10:01:00.000Z");
		// Versions, userinfo, the list and three describes, all but two 304.
		expect(org.requests).toHaveLength(6);
	});

	it("commits a new generation when an object changes, keeping the one before", async () => {
		const { org, sync, snapshot } = setup();
		await sync();
		const invoice = org.objects.get("Invoice__c") as FakeObject;
		invoice.fields.push({ name: "Due__c", type: "date" });
		invoice.changedAt = org.tick();

		expect((await sync()).state).toBe("complete");
		const read = await snapshot();
		expect(read?.origin.file).toMatch(/gen-2[/\\]data\.json$/);
		expect(
			read?.objects
				.find((object) => object.name === "Invoice__c")
				?.fields.map((field) => field.name),
		).toContain("Due__c");
		const generations = [...cacheFiles().keys()].filter((file) =>
			file.endsWith("data.json"),
		);
		expect(generations).toHaveLength(2);

		invoice.changedAt = org.tick();
		await sync();
		expect(
			[...cacheFiles().keys()].filter((file) => file.endsWith("data.json")),
		).toHaveLength(2);
	});

	it("records objects the org will not describe as missing", async () => {
		const { org, sync, snapshot } = setup();
		org.failures.push({
			match: /Setting__mdt\/describe$/,
			status: 403,
			body: JSON.stringify([{ errorCode: "INSUFFICIENT_ACCESS" }]),
		});

		const result = await sync();

		expect(result).toMatchObject({
			state: "incomplete",
			missingObjects: ["Setting__mdt"],
		});
		expect((await snapshot())?.origin).toMatchObject({
			isComplete: false,
			missingObjects: ["Setting__mdt"],
		});
	});

	it("keeps the previous snapshot when the org fails midway", async () => {
		const { org, sync, snapshot } = setup();
		await sync();
		const before = cacheFiles();
		(org.objects.get("Invoice__c") as FakeObject).changedAt = org.tick();
		org.failures.push({ match: /Setting__mdt\/describe$/, status: 500 });

		const result = await sync();

		expect(result).toMatchObject({
			state: "failed",
			error: { kind: "network" },
			keptPrevious: true,
		});
		const read = await snapshot();
		expect(read?.origin.file).toMatch(/gen-1[/\\]data\.json$/);
		expect(read?.origin.lastError).toBe("network");
		// Only the pointer changed, to record the failure.
		const after = cacheFiles();
		expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
	});

	it("keeps the previous snapshot untouched when cancelled", async () => {
		const { org, sync } = setup();
		await sync();
		const before = cacheFiles();
		(org.objects.get("Invoice__c") as FakeObject).changedAt = org.tick();
		const controller = new AbortController();
		org.beforeAnswer = (requestPath) => {
			if (requestPath.endsWith("/describe")) {
				controller.abort();
			}
		};

		const result = await sync({}, controller.signal);

		expect(result).toMatchObject({ state: "cancelled", keptPrevious: true });
		expect(cacheFiles()).toEqual(before);
	});

	it("writes nothing when a first sync is cancelled", async () => {
		const { org, sync } = setup();
		const controller = new AbortController();
		org.beforeAnswer = (requestPath) => {
			if (requestPath.endsWith("/describe")) {
				controller.abort();
			}
		};

		expect((await sync({}, controller.signal)).state).toBe("cancelled");
		expect([...cacheFiles().keys()]).toEqual([]);
	});

	it("stops when the alias now names another org or user, until it is bound again", async () => {
		const { org, sync, snapshot } = setup();
		await sync();
		const before = cacheFiles();
		org.orgId = OTHER_ORG;
		org.userId = OTHER_USER;
		org.token = `${OTHER_ORG}!OTHER.fake.token`;

		const refused = await sync();

		expect(refused).toMatchObject({
			state: "failed",
			error: { kind: "identity" },
		});
		expect(cacheFiles()).toEqual(before);

		expect((await sync({ rebind: true })).state).toBe("complete");
		expect((await readAliasIdentity(cacheRoot, "dev")).value).toEqual({
			orgId: OTHER_ORG,
			userId: OTHER_USER,
		});
		// The first org's snapshot stays under its own identity.
		expect((await snapshot())?.origin.orgId).toBe(ORG);
	});

	it("refuses a session whose org is not the CLI's", async () => {
		const { org, sync } = setup();
		const fetch = org.fetch;
		org.fetch = (async (input, init) => {
			const response = await fetch(input, init);
			if (String(input).endsWith("/userinfo")) {
				return new Response(
					JSON.stringify({
						organization_id: OTHER_ORG,
						user_id: USER,
					}),
				);
			}
			return response;
		}) as typeof globalThis.fetch;

		expect(await sync()).toMatchObject({
			state: "failed",
			error: { kind: "identity" },
		});
		expect([...cacheFiles().keys()]).toEqual([]);
	});

	it("leaves an org and user another process is syncing alone", async () => {
		const { sync } = setup();
		const lock = await createCacheWriter(cacheRoot).lock({
			orgId: ORG,
			userId: USER,
		});

		expect((await sync()).state).toBe("busy");
		await lock?.release();
		expect((await sync()).state).toBe("complete");
	});

	it("asks the CLI for the session again once when the org refuses it", async () => {
		const { org, cli } = setup();
		const expired = org.token;
		org.token = `${ORG}!REFRESHED.fake.token`;
		// The CLI's first answer is the expired session; then the fresh one.
		const run = cli.run;
		let isFirst = true;
		const result = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{
				run: async (args, signal) => {
					const output = await run(args, signal);
					if (isFirst) {
						isFirst = false;
						return {
							...output,
							stdout: output.stdout.replace(org.token, expired),
						};
					}
					return output;
				},
				fetch: org.fetch,
				signal: new AbortController().signal,
			},
		);

		expect(result.state).toBe("complete");
		expect(cli.calls).toHaveLength(2);
	});

	it("reports a CLI without the alias, or without the CLI, and contacts no org", async () => {
		const { org } = setup();
		const { run } = fakeCli(org, "other");
		const missingAlias = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{ run, fetch: org.fetch, signal: new AbortController().signal },
		);
		expect(missingAlias).toMatchObject({
			state: "failed",
			error: {
				kind: "auth",
				message: expect.stringContaining("NamedOrgNotFoundError"),
			},
		});

		const noCli = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{
				run: async () => {
					throw Object.assign(new Error("spawn sf ENOENT"), { code: "ENOENT" });
				},
				fetch: org.fetch,
				signal: new AbortController().signal,
			},
		);
		expect(noCli).toMatchObject({
			state: "failed",
			error: { kind: "cli", message: expect.stringContaining("not found") },
		});
		expect(org.requests).toEqual([]);
	});

	it("sends no token to an instance that is not HTTPS", async () => {
		const { org, cli } = setup();
		org.instanceUrl = "http://fake.my.salesforce.test";

		const result = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{ run: cli.run, fetch: org.fetch, signal: new AbortController().signal },
		);

		expect(result).toMatchObject({ state: "failed", error: { kind: "cli" } });
		expect(org.requests).toEqual([]);
	});

	it("refuses an alias that could leave the cache or the command line", async () => {
		const { org, cli } = setup();
		for (const alias of ["../escape", "a b", "x;rm", ""]) {
			const result = await syncSchema(
				{ cacheRoot, alias },
				{
					run: cli.run,
					fetch: org.fetch,
					signal: new AbortController().signal,
				},
			);
			expect(result, alias).toMatchObject({
				state: "failed",
				error: { kind: "cli" },
			});
		}
		expect(cli.calls).toEqual([]);
	});

	it("commits what it described when its request budget runs out", async () => {
		const { org, cli } = setup();
		const result = await syncSchema(
			{ cacheRoot, alias: "dev", objects: ["Account"] },
			{
				run: cli.run,
				fetch: org.fetch,
				signal: new AbortController().signal,
				concurrency: 1,
				maxRequests: 5,
			},
		);

		expect(result).toMatchObject({
			state: "incomplete",
			objects: 2,
			// The last listed: the budget ran out before it.
			missingObjects: ["Account"],
			requests: 5,
		});
	});
});

describe("sync deadlines", () => {
	/** Never answers; ends only when its signal aborts, as a stalled peer would. */
	const stall = (signal: AbortSignal | null | undefined) =>
		new Promise<never>((_, reject) => {
			if (signal?.aborted) {
				reject(new Error("aborted"));
			}
			signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});

	it("stops a Salesforce CLI that never answers, and contacts no org", async () => {
		const org = fakeOrg();
		const result = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{
				run: (_args, signal) => stall(signal),
				fetch: org.fetch,
				signal: new AbortController().signal,
				cliTimeoutMs: 20,
			},
		);

		expect(result).toMatchObject({
			state: "failed",
			error: { kind: "timeout" },
		});
		expect(org.requests).toEqual([]);
		expect([...cacheFiles().keys()]).toEqual([]);
	});

	it("stops at a request that never answers and keeps the previous snapshot", async () => {
		const { org, cli, sync } = setup();
		await sync();
		const before = cacheFiles();
		(org.objects.get("Invoice__c") as FakeObject).changedAt = org.tick();
		const stalling: typeof fetch = (input, init) =>
			String(input).endsWith("Invoice__c/describe")
				? stall(init?.signal)
				: org.fetch(input, init);

		const result = await syncSchema(
			{ cacheRoot, alias: "dev", objects: ["Account"] },
			{
				run: cli.run,
				fetch: stalling,
				signal: new AbortController().signal,
				concurrency: 1,
				requestTimeoutMs: 20,
			},
		);

		expect(result).toMatchObject({
			state: "failed",
			error: { kind: "timeout" },
			keptPrevious: true,
		});
		const after = cacheFiles();
		expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
	});

	it("tells cancelling from running out of time", async () => {
		const org = fakeOrg();
		const controller = new AbortController();
		const result = await syncSchema(
			{ cacheRoot, alias: "dev" },
			{
				run: (_args, signal) => {
					controller.abort();
					return stall(signal);
				},
				fetch: org.fetch,
				signal: controller.signal,
				cliTimeoutMs: 60_000,
			},
		);

		expect(result).toMatchObject({ state: "cancelled" });
	});
});

describe("credentials in sync messages", () => {
	it("removes session IDs from messages", () => {
		expect(redact(`failed with ${TOKEN} here`)).toBe(
			"failed with [redacted] here",
		);
		expect(holdsCredential(`x ${TOKEN}`)).toBe(true);
		expect(holdsCredential("Authorization: Bearer abc")).toBe(true);
		expect(holdsCredential('{"name":"Session__c","type":"string"}')).toBe(
			false,
		);
	});

	it("removes every credential shape, and the session by value", () => {
		// Built here, so no token-shaped literal is in the repository.
		const refresh = ["5Aep", "0".repeat(40)].join("");
		const jwt = [{ alg: "none" }, { sub: "user" }]
			.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
			.join(".");
		const message = [
			`refresh ${refresh}`,
			`jwt ${jwt}`,
			"Authorization: Bearer opaque-value",
			'{"access_token":"abc123","instance_url":"https://x.test"}',
			"https://x.test/cb?refresh_token=xyz&state=1",
			"token opaque0123456789 in an odd shape",
		].join("\n");

		const redacted = redact(message, ["opaque0123456789"]);

		for (const secret of [
			refresh,
			jwt,
			"opaque-value",
			"abc123",
			"xyz",
			"opaque0123456789",
		]) {
			expect(redacted).not.toContain(secret);
		}
		expect(redacted).toContain('"instance_url":"https://x.test"');
		expect(redacted).toContain("state=1");
	});

	it("refuses to cache a credential, but not schema text that only names one", () => {
		expect(holdsCredential(`x ${["5Aep", "0".repeat(24)].join("")}`)).toBe(
			true,
		);
		expect(holdsCredential("opaque0123456789", ["opaque0123456789"])).toBe(
			true,
		);
		expect(
			holdsCredential(
				'{"name":"Password__c","inlineHelpText":"password: at least 8 characters"}',
			),
		).toBe(false);
	});

	// The refusal is a guard against a defect, so it throws, and the sync
	// process reports it as an internal error.
	it("refuses a snapshot that holds the session's token, whatever its shape", async () => {
		const { org, sync } = setup();
		org.token = "opaque0123456789";
		(org.objects.get("Invoice__c") as FakeObject).fields.push({
			name: "opaque0123456789",
			type: "string",
		});

		await expect(sync()).rejects.toThrow("refusing to write a credential");
		for (const text of cacheFiles().values()) {
			expect(text).not.toContain("opaque0123456789");
		}
	});
});
