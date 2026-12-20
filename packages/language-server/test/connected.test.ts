import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type DescribedObject,
	type OrgIdentity,
	schemaGenerationPath,
	schemaPointerPath,
	serializeAliasBinding,
	serializeSchemaGeneration,
	serializeSchemaPointer,
} from "@tatzeroko/core";
import { ARTIFACTS } from "@tatzeroko/native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompletionItem, Hover, Range } from "vscode-languageserver/node";
import { createConnectedSchemas, digest } from "../src/connected";
import type { ReadCacheFile } from "../src/connected/schema-reader";
import { loadRustSemanticBackend } from "../src/rust-semantic-backend";
import { createWorkspaceService } from "../src/workspace";
import { type ProtocolSession, startProtocolSession } from "./protocol";

// Org schema snapshots read from the cache a sync process writes: which
// project gets which, what is refused, and what is kept when a read fails.

const ORG_A: OrgIdentity = {
	orgId: "00DAAA000000001",
	userId: "005AAA000000001",
};
const ORG_B: OrgIdentity = {
	orgId: "00DBBB000000001",
	userId: "005BBB000000001",
};
const ORG_A_OTHER_USER: OrgIdentity = { ...ORG_A, userId: "005AAA000000002" };

const objects = (field: string): DescribedObject[] => [
	{ name: "Order__c", fields: [{ name: field, type: "date" }] },
];

let cache: string;

const write = (relative: string, text: string) => {
	const file = path.join(cache, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

const bindAlias = (alias: string, identity: OrgIdentity) =>
	write(
		`aliases/${alias}.json`,
		serializeAliasBinding({
			alias,
			...identity,
			resolvedAt: "2026-12-11T08:00:00Z",
		}),
	);

/** Commits a generation as a sync does: data first, then the pointer. */
const commit = (
	identity: OrgIdentity,
	generation: number,
	field: string,
	status: { isComplete?: boolean; lastError?: string } = {},
) => {
	const text = serializeSchemaGeneration(
		identity,
		"2026-12-11T08:00:00Z",
		objects(field),
	);
	write(schemaGenerationPath(identity, generation), text);
	write(
		schemaPointerPath(identity),
		serializeSchemaPointer({
			...identity,
			generation,
			digest: digest(text),
			capturedAt: "2026-12-11T08:00:00Z",
			isComplete: status.isComplete ?? true,
			missingObjects: [],
			...(status.lastError ? { lastError: status.lastError } : {}),
		}),
	);
	return text;
};

const fieldsOf = (
	snapshot:
		| { objects: ReadonlyArray<{ fields: ReadonlyArray<{ name: string }> }> }
		| undefined,
) => snapshot?.objects.flatMap(({ fields }) => fields.map(({ name }) => name));

beforeEach(() => {
	cache = fs.mkdtempSync(path.join(os.tmpdir(), "tz-cache-"));
});

afterEach(() => {
	fs.rmSync(cache, { recursive: true, force: true });
});

describe("connected schemas: which project gets which snapshot", () => {
	it("gives each bound project the snapshot of its own org and user", async () => {
		bindAlias("dev", ORG_A);
		bindAlias("qa", ORG_B);
		commit(ORG_A, 1, "FromA__c");
		commit(ORG_B, 1, "FromB__c");
		const connected = createConnectedSchemas();
		const changes = await connected.refresh(cache, [
			{ project: "/w/a", alias: "dev" },
			{ project: "/w/b", alias: "QA" },
			{ project: "/w/c", alias: "missing" },
		]);
		expect(fieldsOf(changes.get("/w/a"))).toEqual(["FromA__c"]);
		expect(fieldsOf(changes.get("/w/b"))).toEqual(["FromB__c"]);
		expect(changes.has("/w/c")).toBe(false);
		expect(connected.status()).toEqual([
			{
				project: "/w/a",
				alias: "dev",
				...ORG_A,
				capturedAt: "2026-12-11T08:00:00Z",
				isComplete: true,
			},
			{
				project: "/w/b",
				alias: "QA",
				...ORG_B,
				capturedAt: "2026-12-11T08:00:00Z",
				isComplete: true,
			},
			{
				project: "/w/c",
				alias: "missing",
				problem: "alias missing is not bound yet",
			},
		]);
	});

	it("does not follow an alias to another user's data, nor keep the old org's", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "FromA__c");
		const connected = createConnectedSchemas();
		await connected.refresh(cache, [{ project: "/w/a", alias: "dev" }]);

		// Bound again to another user of the same org, not yet synced.
		bindAlias("dev", ORG_A_OTHER_USER);
		const changes = await connected.refresh(cache, [
			{ project: "/w/a", alias: "dev" },
		]);
		expect(changes.get("/w/a")).toBeUndefined();
		expect(changes.has("/w/a")).toBe(true);
		expect(connected.status()[0]).toMatchObject({
			...ORG_A_OTHER_USER,
			problem: "no schema snapshot for this org and user",
		});
		expect(connected.status()[0].isKept).toBeUndefined();
	});

	it("takes a snapshot away from a project no longer bound", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "FromA__c");
		const connected = createConnectedSchemas();
		await connected.refresh(cache, [{ project: "/w/a", alias: "dev" }]);
		const changes = await connected.refresh(cache, []);
		expect([...changes]).toEqual([["/w/a", undefined]]);
		expect(connected.status()).toEqual([]);
	});

	it("refuses an alias file recorded for another alias, and aliases that are paths", async () => {
		write(
			"aliases/dev.json",
			serializeAliasBinding({ alias: "prod", ...ORG_A, resolvedAt: "x" }),
		);
		commit(ORG_A, 1, "FromA__c");
		const connected = createConnectedSchemas();
		const changes = await connected.refresh(cache, [
			{ project: "/w/a", alias: "dev" },
			{ project: "/w/b", alias: "../aliases/dev" },
		]);
		expect(changes.size).toBe(0);
		expect(connected.status().map(({ problem }) => problem)).toEqual([
			"alias: records prod, not dev",
			"alias ../aliases/dev cannot be used",
		]);
	});

	it("reads nothing without a cache folder", async () => {
		const connected = createConnectedSchemas();
		expect(
			(await connected.refresh(undefined, [{ project: "/w/a", alias: "dev" }]))
				.size,
		).toBe(0);
		expect(connected.status()[0].problem).toBe(
			"the client gave no cache folder",
		);
	});
});

describe("connected schemas: failures keep the last good snapshot", () => {
	const refreshA = (connected: ReturnType<typeof createConnectedSchemas>) =>
		connected.refresh(cache, [{ project: "/w/a", alias: "dev" }]);

	it("keeps it when a generation is damaged, another format, or gone", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "FromA__c");
		const connected = createConnectedSchemas();
		const first = (await refreshA(connected)).get("/w/a");

		const damage: Array<[string, () => void]> = [
			[
				"schema generation does not match its digest",
				() =>
					fs.appendFileSync(
						path.join(cache, schemaGenerationPath(ORG_A, 1)),
						" ",
					),
			],
			[
				"schema-pointer: format 2, expected 1",
				() =>
					write(
						schemaPointerPath(ORG_A),
						JSON.stringify({ format: 2, kind: "schema-pointer" }),
					),
			],
			[
				"no schema snapshot for this org and user",
				() => fs.rmSync(path.join(cache, schemaPointerPath(ORG_A))),
			],
		];
		for (const [problem, apply] of damage) {
			commit(ORG_A, 1, "FromA__c");
			await refreshA(connected);
			apply();
			const changes = await refreshA(connected);
			expect(changes.size, problem).toBe(0);
			expect(connected.status()[0], problem).toMatchObject({
				problem,
				isKept: true,
			});
			expect(fieldsOf(first)).toEqual(["FromA__c"]);
		}

		commit(ORG_A, 2, "Newer__c");
		const changes = await refreshA(connected);
		expect(fieldsOf(changes.get("/w/a"))).toEqual(["Newer__c"]);
		expect(connected.status()[0].problem).toBeUndefined();
	});

	it("follows a pointer that moved while it read", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "Old__c");
		let hasMoved = false;
		const read: ReadCacheFile = async (file) => {
			// A sync commits generation 2 and prunes 1 between the two reads.
			if (!hasMoved && file.endsWith(schemaGenerationPath(ORG_A, 1))) {
				hasMoved = true;
				commit(ORG_A, 2, "New__c");
				fs.rmSync(path.dirname(file), { recursive: true });
			}
			return fs.promises.readFile(file, "utf8");
		};
		const connected = createConnectedSchemas({ read });
		const changes = await refreshA(connected);
		expect(fieldsOf(changes.get("/w/a"))).toEqual(["New__c"]);
	});

	it("reports an incomplete snapshot and a failed last sync", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "FromA__c", { isComplete: false, lastError: "rate" });
		const connected = createConnectedSchemas();
		await refreshA(connected);
		expect(connected.status()[0]).toMatchObject({
			isComplete: false,
			lastError: "rate",
		});
	});

	it("keeps it when the cache cannot be read at all, and logs once per read", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "FromA__c");
		const logs: string[] = [];
		let isBroken = false;
		const read: ReadCacheFile = (file) =>
			isBroken
				? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
				: fs.promises.readFile(file, "utf8");
		const connected = createConnectedSchemas({
			read,
			log: (message) => logs.push(message),
		});
		await refreshA(connected);
		isBroken = true;
		expect((await refreshA(connected)).size).toBe(0);
		expect(connected.status()[0]).toMatchObject({
			problem: "cannot read the cache: EACCES",
			isKept: true,
		});
		expect(logs).toEqual(["[tatzeroko] cannot read the org cache: EACCES"]);
	});
});

// Over the protocol: two projects, one bound.
describe("connected schemas: org documents", () => {
	const PROJECT = [{ project: "/w/a", alias: "dev" }];
	const uriOf = (generation: number) =>
		`tatzeroko-org:/${ORG_A.orgId}/${ORG_A.userId}/${generation}/Order__c`;

	it("serves an object of the generation its URI names", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "First__c");
		const connected = createConnectedSchemas();
		await connected.refresh(cache, PROJECT);
		expect(connected.document(uriOf(1))).toContain("\tFirst__c: date\n");
		expect(connected.document(uriOf(2))).toBeUndefined();
		expect(
			connected.document(uriOf(1).replace("Order__c", "Other__c")),
		).toBeUndefined();
		expect(connected.document("file:///Order__c")).toBeUndefined();
	});

	it("keeps serving a replaced generation the same, after the cache pruned it", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "First__c");
		const connected = createConnectedSchemas();
		await connected.refresh(cache, PROJECT);
		const first = connected.document(uriOf(1));

		commit(ORG_A, 2, "Second__c");
		fs.rmSync(path.join(cache, schemaGenerationPath(ORG_A, 1)));
		await connected.refresh(cache, PROJECT);
		expect(connected.document(uriOf(1))).toBe(first);
		expect(connected.document(uriOf(2))).toContain("\tSecond__c: date\n");
	});

	it("gives one text for a generation whose pointer a sync rewrote", async () => {
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "First__c");
		const connected = createConnectedSchemas();
		await connected.refresh(cache, PROJECT);
		const before = connected.document(uriOf(1));
		commit(ORG_A, 1, "First__c", { isComplete: false, lastError: "network" });
		await connected.refresh(cache, PROJECT);
		expect(connected.status()).toMatchObject([{ lastError: "network" }]);
		expect(connected.document(uriOf(1))).toBe(before);
	});

	it("holds a bounded number of replaced generations, and every current one", async () => {
		bindAlias("dev", ORG_A);
		const connected = createConnectedSchemas();
		for (let generation = 1; generation <= 12; generation++) {
			commit(ORG_A, generation, `Gen${generation}__c`);
			await connected.refresh(cache, PROJECT);
		}
		const held = Array.from(
			{ length: 12 },
			(_, index) => connected.document(uriOf(index + 1)) !== undefined,
		);
		// The current generation and the 8 replaced before it.
		expect(held).toEqual([...Array(3).fill(false), ...Array(9).fill(true)]);
	});
});

describe("connected schemas over the protocol", () => {
	let base: string;
	let session: ProtocolSession;
	const PROBE =
		"public class Probe { void m(Order__c o) { Object d = o.OrgOnly__c; o. } }";
	const probeIn = (project: string) =>
		path.join(base, project, "src/classes/Probe.cls");

	beforeEach(async () => {
		base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-connected-"));
		for (const project of ["bound", "free"]) {
			fs.mkdirSync(path.join(base, project, "src/classes"), {
				recursive: true,
			});
			fs.writeFileSync(
				path.join(base, project, "sfdx-project.json"),
				'{"packageDirectories":[{"path":"src"}]}',
			);
			fs.writeFileSync(probeIn(project), PROBE);
		}
		bindAlias("dev", ORG_A);
		commit(ORG_A, 1, "OrgOnly__c");
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
			initializationOptions: { apexCompletion: "always" },
		});
		const end = Date.now() + 10000;
		while (Date.now() < end) {
			const status = await session.client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 2) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		for (const project of ["bound", "free"]) {
			await session.client.sendNotification("textDocument/didOpen", {
				textDocument: {
					uri: pathToFileURL(probeIn(project)).href,
					languageId: "apex",
					version: 1,
					text: PROBE,
				},
			});
		}
	});

	afterEach(async () => {
		await session.stop();
		fs.rmSync(base, { recursive: true, force: true });
	});

	const ask = async <T>(method: string, project: string, needle: string) => {
		const character = PROBE.indexOf(needle) + needle.length;
		return session.client.sendRequest<T>(method, {
			textDocument: { uri: pathToFileURL(probeIn(project)).href },
			position: { line: 0, character },
		});
	};

	/** Waits until the status lists the bindings; the notification has no reply. */
	const connect = async (
		bindings: Array<{ project: string; alias: string }>,
	) => {
		await session.client.sendNotification("tatzeroko/connected", {
			cacheRoot: cache,
			bindings,
		});
		for (let attempt = 0; attempt < 100; attempt++) {
			const { connected } = await session.client.sendRequest<{
				connected: unknown[];
			}>("tatzeroko/status");
			if (connected.length === bindings.length) {
				return connected;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error("bindings not applied");
	};

	it("answers from the snapshot in the bound project only, and stops when unbound", async () => {
		const labels = async (project: string) =>
			(
				await ask<CompletionItem[] | null>(
					"textDocument/completion",
					project,
					"o.",
				)
			)?.map(({ label }) => label) ?? [];
		expect(await labels("bound")).not.toContain("OrgOnly__c");

		const status = await connect([
			{ project: path.join(base, "bound"), alias: "dev" },
		]);
		expect(status).toMatchObject([{ alias: "dev", ...ORG_A }]);
		expect(await labels("bound")).toContain("OrgOnly__c");
		expect(await labels("free")).not.toContain("OrgOnly__c");

		const hover = await ask<Hover | null>(
			"textDocument/hover",
			"bound",
			"o.OrgOn",
		);
		expect(JSON.stringify(hover?.contents)).toContain("00DAAA000000001");
		expect(
			await ask<Hover | null>("textDocument/hover", "free", "o.OrgOn"),
		).toBeNull();

		await connect([]);
		expect(await labels("bound")).not.toContain("OrgOnly__c");
	});

	it("opens a field only the org has in the document of the generation that answered", async () => {
		type Located = Array<{ uri: string; range: Range }>;
		const definition = () =>
			ask<Located | null>("textDocument/definition", "bound", "o.OrgOn");
		const documentText = (uri: string) =>
			session.client.sendRequest<string | null>("tatzeroko/orgDocument", {
				uri,
			});
		const nameAt = (text: string | null, { start, end }: Range) => {
			expect(start.line).toBe(end.line);
			return text
				?.split("\n")
				[start.line].slice(start.character, end.character);
		};
		const bindings = [{ project: path.join(base, "bound"), alias: "dev" }];
		await connect(bindings);

		const [first] = (await definition()) ?? [];
		expect(first?.uri).toBe(
			`tatzeroko-org:/${ORG_A.orgId}/${ORG_A.userId}/1/Order__c`,
		);
		const firstText = await documentText(first.uri);
		expect(nameAt(firstText, first.range)).toBe("OrgOnly__c");

		// A sync commits generation 2, with a field before this one, and prunes 1.
		const text = serializeSchemaGeneration(ORG_A, "2026-12-11T09:00:00Z", [
			{
				name: "Order__c",
				fields: [
					{ name: "Earlier__c", type: "string" },
					{ name: "OrgOnly__c", type: "date" },
				],
			},
		]);
		write(schemaGenerationPath(ORG_A, 2), text);
		write(
			schemaPointerPath(ORG_A),
			serializeSchemaPointer({
				...ORG_A,
				generation: 2,
				digest: digest(text),
				capturedAt: "2026-12-11T09:00:00Z",
				isComplete: true,
				missingObjects: [],
			}),
		);
		fs.rmSync(path.join(cache, schemaGenerationPath(ORG_A, 1)));
		await connect(bindings);

		let second: Located[number] | undefined;
		for (
			let attempt = 0;
			attempt < 100 && !second?.uri.endsWith("/2/Order__c");
			attempt++
		) {
			[second] = (await definition()) ?? [];
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(second?.uri).toBe(
			`tatzeroko-org:/${ORG_A.orgId}/${ORG_A.userId}/2/Order__c`,
		);
		expect(second && nameAt(await documentText(second.uri), second.range)).toBe(
			"OrgOnly__c",
		);
		// The first answer still opens on what it pointed at.
		expect(await documentText(first.uri)).toBe(firstText);
		expect(nameAt(await documentText(first.uri), first.range)).toBe(
			"OrgOnly__c",
		);
	});
});

describe("connected schemas in the workspace service", () => {
	it("keeps a project's snapshot through a rescan", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rescan-"));
		try {
			fs.mkdirSync(path.join(base, "src/classes"), { recursive: true });
			const manifest = path.join(base, "sfdx-project.json");
			fs.writeFileSync(manifest, '{"packageDirectories":[{"path":"src"}]}');
			const service = createWorkspaceService({
				roots: [base],
				onTypings: () => {},
			});
			await service.initialize();

			bindAlias("dev", ORG_A);
			commit(ORG_A, 1, "OrgOnly__c");
			const connected = createConnectedSchemas();
			service.setSchemaSnapshots(
				await connected.refresh(cache, [{ project: base, alias: "dev" }]),
			);
			const probe = path.join(base, "src/classes/Probe.cls");
			const text = "public class Probe { void m(Order__c o) { o. } }";
			const labels = () =>
				service
					.apexCompletion(probe, text, text.indexOf("o.") + 2)
					?.items.map(({ label }) => label);
			expect(labels()).toContain("OrgOnly__c");

			// A changed manifest rebuilds the workspace from scratch.
			fs.writeFileSync(
				manifest,
				'{"packageDirectories":[{"path":"src","default":true}]}',
			);
			service.filesChanged([manifest]);
			await service.idle();
			expect(labels()).toContain("OrgOnly__c");

			// Without the snapshot, Order__c is unknown: nothing is offered.
			service.setSchemaSnapshots(new Map([[base, undefined]]));
			expect(labels()).toBeUndefined();
			service.dispose();
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});

	it.each([
		"native",
		"wasm",
	] as const)("adds and removes bound org fields in Rust completion (%s)", async (kind) => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-rust-connected-"));
		const service = createWorkspaceService({
			roots: [base],
			onTypings: () => {},
			rustSemantic: loadRustSemanticBackend(kind, ARTIFACTS),
		});
		try {
			fs.mkdirSync(path.join(base, "src/classes"), { recursive: true });
			fs.writeFileSync(
				path.join(base, "sfdx-project.json"),
				'{"packageDirectories":[{"path":"src"}]}',
			);
			const probe = path.join(base, "src/classes/Probe.cls");
			fs.writeFileSync(probe, "public class Probe {}");
			await service.initialize();

			bindAlias("dev", ORG_A);
			commit(ORG_A, 1, "OrgOnly__c");
			const connected = createConnectedSchemas();
			const text =
				"public class Probe { void m() { [SELECT Org FROM Order__c]; } }";
			const labels = () =>
				service
					.apexCompletion(probe, text, text.indexOf("Org") + 3)
					?.items.map(({ label }) => label);

			service.documentChanged(probe, text, 1);
			await service.idle();
			service.setSchemaSnapshots(
				await connected.refresh(cache, [{ project: base, alias: "dev" }]),
			);
			expect(labels()).toContain("OrgOnly__c");

			service.setSchemaSnapshots(new Map([[base, undefined]]));
			expect(labels()).not.toContain("OrgOnly__c");
		} finally {
			await service.dispose();
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});
