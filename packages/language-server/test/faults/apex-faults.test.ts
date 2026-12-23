import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePath } from "@tatzeroko/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApexBackendKind, loadApexBackend } from "../../src/apex-backend";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../../src/workspace";
import { recordApex } from "../engine-records";

/**
 * The service over each build with real panics in the engine, from
 * `build:rust --fault-injection`: a question whose text is the fault name
 * panics. The failure stops Apex and is reported; the server, its other
 * answers and its shutdown are unaffected; a scan starts a new engine and
 * document store, which answer.
 */
const artifacts =
	process.env.TATZEROKO_FAULT_ARTIFACTS ??
	path.join(__dirname, "..", "..", "..", "native", "fault-artifacts");

const FAULT = "tatzeroko-fault-injection";

const CTL = "public class Ctl { public static String find() { return ''; } }";
const CALLER = "public class Caller { void go() { Ctl.find(); } }";
const FILES: Readonly<Record<string, string>> = {
	"sfdx-project.json": '{"packageDirectories":[{"path":"src"}]}',
	"src/classes/Ctl.cls": CTL,
	"src/classes/Caller.cls": CALLER,
	"src/lwc/btn/btn.js": "export default class Btn {}\n",
};

describe.each<ApexBackendKind>([
	"native",
	"wasm",
])("WorkspaceService when the %s engine panics", (kind) => {
	let root: string;
	let service: WorkspaceService | undefined;
	let logged: string[];
	// As the service names files: on Windows, `c:/…` with forward slashes.
	const at = (file: string) => normalizePath(`${root}/${file}`);

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz fault ")));
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		logged = [];
	});

	afterEach(async () => {
		await service?.dispose();
		service = undefined;
		fs.rmSync(root, { recursive: true, force: true });
	});

	const definitions = (text = CALLER) =>
		(service as WorkspaceService)
			.definitions(at("src/classes/Caller.cls"), text, text.indexOf("find"))
			.map(({ file, offset }) => ({ file, offset }));

	it("stops Apex, keeps serving, and answers again with a new engine after a scan", async () => {
		const apex = loadApexBackend(kind, artifacts);
		expect(apex).not.toHaveProperty("failure");
		expect(apex.fallbacks).toEqual([]);
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			log: (message) => logged.push(message),
			delayMs: 0,
			apex,
		});
		await service.initialize();
		const found = [
			{ file: at("src/classes/Ctl.cls"), offset: CTL.indexOf("find") },
		];
		expect(definitions()).toEqual(found);
		service.documentChanged(at("src/classes/Caller.cls"), CALLER, {
			version: 1,
		});
		await service.idle();
		expect(service.status().apexEngine?.openDocuments).toBe(1);

		// The panic fails one question, which has no answer.
		expect(definitions(FAULT)).toEqual([]);
		const failure =
			kind === "native"
				? /the Apex engine panicked: injected fault/
				: /WebAssembly instance failed and was discarded/;
		expect(service.status().apexEngine?.failure).toMatch(failure);
		expect(logged).toEqual([expect.stringMatching(failure)]);

		// What needs no Apex is still answered, and editing goes on.
		expect(definitions()).toEqual([]);
		expect(service.status().files.lwc).toBe(1);
		const edited = `${CALLER}\n`;
		service.documentChanged(at("src/classes/Caller.cls"), edited, {
			version: 2,
		});
		await service.idle();

		// A scan starts a new engine, and the next change enters a new store.
		service.filesChanged([at("sfdx-project.json")]);
		await service.idle();
		expect(service.status().apexEngine).not.toHaveProperty("failure");
		expect(definitions(edited)).toEqual(found);
		service.documentChanged(at("src/classes/Caller.cls"), CALLER, {
			version: 3,
			changes: [{ range: [edited.length - 1, edited.length], text: "" }],
		});
		await service.idle();
		expect(definitions()).toEqual(found);
		expect(service.status().apexEngine?.openDocuments).toBe(1);
		expect(logged).toHaveLength(1);
	});
	it("keeps or replaces the open documents' store as a rescan's engine panics", async () => {
		const backend = loadApexBackend(kind, artifacts);
		if ("failure" in backend) {
			throw new Error(backend.failure);
		}
		// Engine 2, which the rescan makes, panics on its first index call.
		const { apex, engines, stores } = recordApex(backend, (engine, number) => {
			if (number === 2) {
				engine.nextIndex = (indexFiles, files) =>
					indexFiles([[FAULT, ""], ...files]);
			}
		});
		service = createWorkspaceService({
			roots: [root],
			onTypings: () => {},
			log: (message) => logged.push(message),
			delayMs: 0,
			apex,
		});
		await service.initialize();
		service.documentChanged(at("src/classes/Caller.cls"), CALLER, {
			version: 1,
		});
		await service.idle();

		service.filesChanged([at("sfdx-project.json")]);
		await service.idle();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const failure =
			kind === "native"
				? /the Apex engine panicked: injected fault/
				: /WebAssembly instance failed and was discarded/;
		expect(service.status().apexEngine?.failure).toMatch(failure);
		expect(engines.map(({ disposed }) => disposed)).toEqual([1, 1]);
		// A trap discards the WebAssembly instance, and the store in it.
		expect(stores.map(({ disposed }) => disposed)).toEqual(
			kind === "native" ? [0] : [1, 0],
		);

		// A scan starts a new engine, which the open document enters.
		service.filesChanged([at("sfdx-project.json")]);
		await service.idle();
		expect(service.status().apexEngine).not.toHaveProperty("failure");
		expect(service.status().apexEngine?.openDocuments).toBe(
			kind === "native" ? 1 : 0,
		);
		const edited = `${CALLER}\n`;
		service.documentChanged(at("src/classes/Caller.cls"), edited, {
			version: 2,
			changes: [{ range: [CALLER.length, CALLER.length], text: "\n" }],
		});
		await service.idle();
		expect(service.status().apexEngine).not.toHaveProperty("failure");
		expect(service.status().apexEngine?.openDocuments).toBe(1);
		expect(definitions(edited)).toEqual([
			{ file: at("src/classes/Ctl.cls"), offset: CTL.indexOf("find") },
		]);
		expect(logged).toHaveLength(1);
	});
});
