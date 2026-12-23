import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SchemaSnapshot } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApexBackendKind } from "../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

// Org schema snapshots that arrive while a scan loads: the workspace that
// becomes current answers with the service's snapshots as they are then.

/**
 * Every `readFile` of the service's own module passes through `hook` when one
 * is set, which may hold it.
 */
const reads = vi.hoisted(() => ({
	hook: undefined as
		| ((file: string, read: () => Promise<string>) => Promise<string>)
		| undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = ((file: unknown, ...rest: unknown[]) => {
		const read = () =>
			(actual.readFile as (...args: unknown[]) => Promise<string>)(
				file,
				...rest,
			);
		return reads.hook && typeof file === "string"
			? reads.hook(file, read)
			: read();
	}) as typeof actual.readFile;
	return { ...actual, readFile, default: { ...actual, readFile } };
});

/** A snapshot whose only object, Order__c, has one field. */
const snapshot = (field: string): SchemaSnapshot => ({
	origin: {
		orgId: "00DAAA000000001",
		userId: "005AAA000000001",
		capturedAt: "2026-12-11T08:00:00Z",
		isComplete: true,
		missingObjects: [],
		file: "/cache/schema.json",
		generation: 1,
	},
	objects: [
		{
			name: "Order__c",
			fields: [
				{
					name: field,
					type: "date",
					offset: 0,
					position: { line: 0, column: 0 },
				},
			],
		},
	],
});

/** Waits for a condition the service reaches on its own, such as a read. */
const until = async (condition: () => boolean): Promise<void> => {
	for (let tries = 0; !condition(); tries++) {
		if (tries > 2000) {
			throw new Error("timed out waiting for the read");
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
};

describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("schema snapshots set while a scan loads (%s)", (kind) => {
	let base: string;
	let service: WorkspaceService;
	let release: () => void;

	const manifest = () => path.join(base, "sfdx-project.json");
	const write = (relative: string, text: string) => {
		const file = path.join(base, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};

	/** Field names completion offers on an Order__c, if Order__c is known. */
	const labels = () => {
		const text = "public class Probe { void m(Order__c o) { o. } }";
		return service
			.apexCompletion(
				path.join(base, "app/classes/Probe.cls"),
				text,
				text.indexOf("o.") + 2,
			)
			?.items.map(({ label }) => label);
	};

	/**
	 * Holds the next read of a file whose name ends in `suffix` until the
	 * returned function runs; resolves once the read is held.
	 */
	const holdRead = async (suffix: string): Promise<void> => {
		let isHeld = false;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		reads.hook = async (file, read) => {
			if (!isHeld && file.endsWith(suffix)) {
				isHeld = true;
				await held;
			}
			return read();
		};
		await until(() => isHeld);
	};

	/** Changes the manifest, which rebuilds the workspace from scratch. */
	const rescan = (packageDirectories: string) => {
		fs.writeFileSync(
			manifest(),
			`{"packageDirectories":[${packageDirectories}]}`,
		);
		service.filesChanged([manifest()]);
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-snap-")));
		write("sfdx-project.json", '{"packageDirectories":[{"path":"app"}]}');
		// A declaration file, read in the first stage.
		write("app/classes/Held.cls", "public class Held {}");
		// A metadata reference, read in the second stage.
		write(
			"app/flexipages/Held.flexipage-meta.xml",
			'<?xml version="1.0" encoding="UTF-8"?><FlexiPage xmlns="http://soap.sforce.com/2006/04/metadata"></FlexiPage>',
		);
		release = () => {};
		service = createWorkspaceService({
			apex: loadApex(kind),
			roots: [base],
			onTypings: () => {},
		});
	});

	afterEach(async () => {
		release();
		reads.hook = undefined;
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("keeps a snapshot set while the first start loads", async () => {
		const starting = service.initialize();
		await holdRead("Held.cls");
		service.setSchemaSnapshots(new Map([[base, snapshot("OrgOnly__c")]]));
		release();
		await starting;

		expect(labels()).toContain("OrgOnly__c");
	});

	it("keeps a snapshot set while a rescan loads", async () => {
		await service.initialize();
		expect(labels()).toBeUndefined();

		rescan('{"path":"app","default":true}');
		await holdRead("Held.cls");
		service.setSchemaSnapshots(new Map([[base, snapshot("OrgOnly__c")]]));
		release();
		await service.idle();

		expect(labels()).toContain("OrgOnly__c");
	});

	it("takes a snapshot replaced while a rescan loads", async () => {
		await service.initialize();
		service.setSchemaSnapshots(new Map([[base, snapshot("OrgOnly__c")]]));

		rescan('{"path":"app","default":true}');
		await holdRead("Held.cls");
		service.setSchemaSnapshots(new Map([[base, snapshot("Other__c")]]));
		release();
		await service.idle();

		expect(labels()).toContain("Other__c");
		expect(labels()).not.toContain("OrgOnly__c");
	});

	it("drops a snapshot cleared while a rescan loads", async () => {
		await service.initialize();
		service.setSchemaSnapshots(new Map([[base, snapshot("OrgOnly__c")]]));
		expect(labels()).toContain("OrgOnly__c");

		rescan('{"path":"app","default":true}');
		await holdRead("Held.cls");
		service.setSchemaSnapshots(new Map([[base, undefined]]));
		release();
		await service.idle();

		// Without the snapshot, Order__c is unknown: nothing is offered.
		expect(labels()).toBeUndefined();
	});

	it("keeps a snapshot set while a rescan loads its second stage", async () => {
		await service.initialize();

		rescan('{"path":"app","default":true}');
		await holdRead("Held.flexipage-meta.xml");
		service.setSchemaSnapshots(new Map([[base, snapshot("OrgOnly__c")]]));
		release();
		await service.idle();

		expect(labels()).toContain("OrgOnly__c");
	});
});
