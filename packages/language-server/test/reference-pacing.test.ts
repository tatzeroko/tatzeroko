import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ApexEngine,
	HostWorkspace,
	parseProject,
	WorkspaceModel,
} from "@tatzeroko/core";
import { loadBackend } from "@tatzeroko/native";
import { afterEach, describe, expect, it } from "vitest";
import {
	CancellationTokenSource,
	LSPErrorCodes,
} from "vscode-languageserver/node";
import { type ProtocolSession, startProtocolSession } from "./protocol";

const ROOT = "/w";
const SVC = "public class Svc {\n\tpublic static void foo() {}\n}\n";
const FOO = SVC.indexOf("foo");
const svc = `${ROOT}/app/classes/Svc.cls`;
const userFile = (index: number) =>
	`${ROOT}/app/classes/U${String(index).padStart(4, "0")}.cls`;
/** A class that calls `Svc.foo` `calls` times. */
const userText = (index: number, calls = 1) =>
	`public class U${String(index).padStart(4, "0")} {\n\tvoid go() {\n${"\t\tSvc.foo();\n".repeat(calls)}\t}\n}\n`;

const LABELS =
	"<CustomLabels><labels><fullName>Greeting</fullName></labels></CustomLabels>";
const labelFile = (index: number) =>
	`${ROOT}/app/classes/L${String(index).padStart(4, "0")}.cls`;
const labelText = (index: number) =>
	`public class L${String(index).padStart(4, "0")} {\n\tString s = Label.Greeting;\n}\n`;
const componentFile = (index: number) =>
	`${ROOT}/app/lwc/c${index}/c${index}.js`;
const COMPONENT =
	"import greeting from '@salesforce/label/c.Greeting';\nexport default class C {}\n";

/** Waits about `ms` milliseconds without letting the event loop turn. */
const busy = (ms: number) => {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// Spins, as an engine question does.
	}
};

const runtime = loadBackend("native").createRuntime(1);

type Asked = { question: string; file?: string; from?: number };

/**
 * A workspace over the native engine whose questions about a file each take
 * `cost` ms and are listed in `asked`; `onAsk` runs after each.
 */
const createPacedWorkspace = (
	texts: ReadonlyMap<string, string>,
	cost: number,
	onAsk: (asked: ReadonlyArray<Asked>) => void = () => {},
) => {
	const asked: Asked[] = [];
	const workspace = new HostWorkspace((schema) => {
		const engine = runtime.createSemanticWorkspace(schema);
		const record = (entry: Asked) => {
			asked.push(entry);
			busy(cost);
			onAsk(asked);
		};
		const paced: ApexEngine = {
			...engine,
			occurrencesWindow: (file, text, name, isType, window) => {
				const found = engine.occurrencesWindow(
					file,
					text,
					name,
					isType,
					window,
				);
				record({ question: "occurrencesWindow", file, from: window.from });
				return found;
			},
			labelUses: (file, text) => {
				const found = engine.labelUses(file, text);
				record({ question: "labelUses", file });
				return found;
			},
			filesMentioningPage: (name, after, limit) => {
				asked.push({ question: `filesMentioningPage ${name} ${limit}` });
				return engine.filesMentioningPage(name, after, limit);
			},
		};
		return paced;
	});
	workspace.setModel(
		new WorkspaceModel([
			parseProject(
				`${ROOT}/sfdx-project.json`,
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	for (const [file, text] of texts) {
		workspace.update(file, text);
	}
	const reads: string[] = [];
	/** Reads from memory: each settles without a turn of the event loop. */
	const read = (file: string) => {
		reads.push(file);
		return Promise.resolve(texts.get(file));
	};
	const files = (question: string) =>
		asked.flatMap((entry) =>
			entry.question === question && entry.file ? [entry.file] : [],
		);
	return { workspace, asked, files, read, reads };
};

const users = (count: number, calls = 1) =>
	new Map([
		[svc, SVC],
		...Array.from(
			{ length: count },
			(_, index) => [userFile(index), userText(index, calls)] as const,
		),
	]);

const labelUsers = (count: number) =>
	new Map([
		[`${ROOT}/app/labels/CustomLabels.labels-meta.xml`, LABELS],
		...Array.from(
			{ length: count },
			(_, index) => [labelFile(index), labelText(index)] as const,
		),
	]);

const GREETING = labelText(0).indexOf("Greeting");

describe("a reference search's pacing", () => {
	it("lets the event loop turn while texts come from memory", async () => {
		// Reads that settle without a turn, and questions of 1 ms: a turn
		// comes within 5 files, and a cancellation sent from another callback
		// during the first question is seen there.
		const controller = new AbortController();
		const { workspace, files, read } = createPacedWorkspace(
			users(50),
			1,
			(asked) => {
				if (asked.filter(({ file }) => file).length === 1) {
					setImmediate(() => controller.abort());
				}
			},
		);
		const report = await workspace.references(
			svc,
			SVC,
			FOO,
			read,
			controller.signal,
		);
		expect(report.cancelled).toBe(true);
		const asked = files("occurrencesWindow");
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.length).toBeLessThanOrEqual(5);
	});

	it("lets the event loop turn between label candidates whose texts come from memory", async () => {
		const controller = new AbortController();
		const { workspace, files, read } = createPacedWorkspace(
			labelUsers(50),
			1,
			(asked) => {
				if (asked.filter(({ file }) => file).length === 1) {
					setImmediate(() => controller.abort());
				}
			},
		);
		const report = await workspace.references(
			labelFile(0),
			labelText(0),
			GREETING,
			read,
			controller.signal,
		);
		expect(report.cancelled).toBe(true);
		const asked = files("labelUses");
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.length).toBeLessThanOrEqual(5);
	});

	it("asks no file after a cancellation in the turn the search lets the loop take, for methods and labels alike", async () => {
		// Each question outlasts the time between turns, so the search turns
		// after every file; the cancellation comes in the turn after the
		// second, when no question runs and no read is awaited.
		const searches = [
			{ texts: users(20), file: svc, text: SVC, offset: FOO },
			{
				texts: labelUsers(20),
				file: labelFile(0),
				text: labelText(0),
				offset: GREETING,
			},
		];
		for (const { texts, file, text, offset } of searches) {
			const controller = new AbortController();
			const { workspace, asked, read } = createPacedWorkspace(
				texts,
				5,
				(asked) => {
					if (asked.filter(({ file }) => file).length === 2) {
						setImmediate(() => controller.abort());
					}
				},
			);
			const report = await workspace.references(
				file,
				text,
				offset,
				read,
				controller.signal,
			);
			expect(report.cancelled).toBe(true);
			expect(asked.filter(({ file }) => file)).toHaveLength(2);
		}
	});

	it("reads no other importing component once cancelled, while texts come from memory", async () => {
		const texts = new Map([
			...labelUsers(1),
			...Array.from(
				{ length: 30 },
				(_, index) => [componentFile(index), COMPONENT] as const,
			),
		]);
		const controller = new AbortController();
		const { workspace, read, reads } = createPacedWorkspace(texts, 0);
		const counted = (file: string) => {
			busy(1);
			if (reads.length === 0) {
				setImmediate(() => controller.abort());
			}
			return read(file);
		};
		const report = await workspace.references(
			labelFile(0),
			labelText(0),
			GREETING,
			counted,
			controller.signal,
		);
		expect(report.cancelled).toBe(true);
		const components = reads.filter((file) => file.endsWith(".js"));
		expect(components.length).toBeGreaterThan(0);
		expect(components.length).toBeLessThanOrEqual(5);
	});

	it("answers every importing component when not cancelled", async () => {
		const texts = new Map([
			...labelUsers(1),
			...Array.from(
				{ length: 30 },
				(_, index) => [componentFile(index), COMPONENT] as const,
			),
		]);
		const { workspace, read } = createPacedWorkspace(texts, 0);
		const report = await workspace.references(
			labelFile(0),
			labelText(0),
			GREETING,
			read,
		);
		expect(
			report.references.filter(({ file }) => file.endsWith(".js")),
		).toHaveLength(30);
	});

	it("stops between windows of a file once cancelled", async () => {
		const controller = new AbortController();
		const { workspace, asked, read } = createPacedWorkspace(
			users(1, 640),
			5,
			(asked) => {
				if (asked.filter(({ file }) => file === userFile(0)).length === 1) {
					setImmediate(() => controller.abort());
				}
			},
		);
		const report = await workspace.references(
			svc,
			SVC,
			FOO,
			read,
			controller.signal,
		);
		expect(report.cancelled).toBe(true);
		expect(asked.filter(({ file }) => file === userFile(0))).toEqual([
			{ question: "occurrencesWindow", file: userFile(0), from: 0 },
		]);
	});

	it("reads a file's places in windows and answers them all, in order", async () => {
		const { workspace, asked, read } = createPacedWorkspace(users(1, 150), 0);
		const report = await workspace.references(svc, SVC, FOO, read);
		const text = userText(0, 150);
		const calls = Array.from(
			{ length: 150 },
			(_, index) =>
				text.indexOf("Svc.foo();") + index * "\t\tSvc.foo();\n".length + 4,
		);
		expect(
			report.references
				.filter(({ file }) => file === userFile(0))
				.map(({ offset }) => offset),
		).toEqual(calls);
		expect(
			asked.filter(({ file }) => file === userFile(0)).map(({ from }) => from),
		).toEqual([0, 64, 128]);
	});

	it("asks for the files in pages and answers for every page", async () => {
		const { workspace, asked, read } = createPacedWorkspace(users(600), 0);
		const report = await workspace.references(svc, SVC, FOO, read);
		expect(new Set(report.references.map(({ file }) => file)).size).toBe(600);
		expect(
			asked.filter(({ question }) => question.startsWith("filesMentioning")),
		).toHaveLength(3);
	});
});

describe("references over the protocol", () => {
	/** Classes that call `Svc.foo`: more than the reads a search keeps going. */
	const USERS = 40;
	/** Reads a search has going at most: the file searched and those ahead. */
	const MOST_READS = 9;
	let base: string;
	let session: ProtocolSession | undefined;

	afterEach(async () => {
		await session?.stop();
		session = undefined;
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("aborts the search when the client cancels the request, answers RequestCancelled and reads no more", async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz-rp-")));
		const write = (file: string, text: string) => {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		};
		write(
			path.join(base, "sfdx-project.json"),
			'{"packageDirectories":[{"path":"app"}]}',
		);
		const declaring = path.join(base, "app/classes/Svc.cls");
		write(declaring, SVC);
		for (let index = 0; index < USERS; index++) {
			write(
				path.join(base, `app/classes/U${index}.cls`),
				userText(index).replace(/U\d+/, `U${index}`),
			);
		}
		session = await startProtocolSession({
			workspaceFolders: [{ uri: pathToFileURL(base).href, name: "w" }],
		});
		const { client } = session;
		const end = Date.now() + 10000;
		while (Date.now() < end) {
			const status = await client.sendRequest<{ projects?: number }>(
				"tatzeroko/status",
			);
			if (status.projects === 1) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const service = session.context.state.service;
		if (!service) {
			throw new Error("no service");
		}
		await service.idle();
		const uri = pathToFileURL(declaring).href;
		await client.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId: "apex", version: 1, text: SVC },
		});
		const position = { line: 1, character: SVC.split("\n")[1].indexOf("foo") };
		const found = await client.sendRequest<unknown[] | null>(
			"textDocument/references",
			{
				textDocument: { uri },
				position,
				context: { includeDeclaration: false },
			},
		);
		expect(found).toHaveLength(USERS);

		// Reads of 20 ms, the first of which cancels the request.
		const cancelling = new CancellationTokenSource();
		const requested: string[] = [];
		const readText = service.readText;
		Object.assign(service, {
			readText: async (file: string) => {
				requested.push(file);
				if (requested.length === 1) {
					cancelling.cancel();
				}
				await new Promise((resolve) => setTimeout(resolve, 20));
				return readText(file);
			},
		});
		const asking = client.sendRequest(
			"textDocument/references",
			{
				textDocument: { uri },
				position,
				context: { includeDeclaration: false },
			},
			cancelling.token,
		);
		await expect(asking).rejects.toMatchObject({
			code: LSPErrorCodes.RequestCancelled,
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(requested.length).toBeGreaterThan(0);
		expect(requested.length).toBeLessThanOrEqual(MOST_READS);
	});
});
