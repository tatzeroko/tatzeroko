import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { openChannelFolder } from "@tatzeroko/typescript-plugin/channel";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-languageserver/node";
import { TsServer } from "../../typescript-plugin/test/tsserver-process";
import { createTypingsChannel } from "../src/typings-channel";

const SERVER = path.join(__dirname, "../bin/server.js");
const PLUGIN = path.join(
	__dirname,
	"../../typescript-plugin/dist/standalone.js",
);

/**
 * The typings channel end to end: the built server and the built plugin in a
 * real tsserver, as an editor without `configurePlugin` runs them. On Windows
 * over named pipes, which take a secret.
 */
describe("typings channel", () => {
	const isWindows = process.platform === "win32";
	const secret = isWindows ? randomBytes(32).toString("base64") : undefined;
	let root: string;
	let directory: string;
	const running: Array<{ stop: () => Promise<void> }> = [];
	const at = (file: string) => path.join(root, file);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
		return at(file);
	};
	const apex = (parameter: string) =>
		`public class Greeter {\n\t@AuraEnabled public static Row greet(${parameter}) { return null; }\n\tpublic class Row { @AuraEnabled public String title; }\n}\n`;

	const lwc = "app/force-app/lwc/hello/hello.js";
	const otherLwc = "other/force-app/lwc/thing/thing.js";
	const script = [
		'import greet from "@salesforce/apex/Greeter.greet";',
		'import welcome from "@salesforce/label/c.Welcome";',
		'greet({ name: "x" }).then((row) => row.title);',
		"welcome;",
		"",
	].join("\n");
	const otherScript =
		'import count from "@salesforce/apex/Other.count";\nimport greet from "@salesforce/apex/Greeter.greet";\ncount();\ngreet();\n';
	const label = (name: string) =>
		`<CustomLabels><labels><fullName>${name}</fullName><value>Hi</value></labels></CustomLabels>`;

	/** A language server process, initialized with or without the channel. */
	const startServer = async (session: string | undefined, quiet = false) => {
		const child = spawn(process.execPath, [SERVER, "--stdio"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const client: MessageConnection = createMessageConnection(
			new StreamMessageReader(child.stdout),
			new StreamMessageWriter(child.stdin),
		);
		const indexed = new Promise<void>((resolve) => {
			client.onNotification(
				"tatzeroko/state",
				({ indexing }: { indexing: boolean }) => {
					if (!indexing) {
						resolve();
					}
				},
			);
		});
		const notified: string[] = [];
		client.onNotification((method) => void notified.push(method));
		client.onRequest(() => null);
		client.listen();
		await client.sendRequest("initialize", {
			processId: process.pid,
			rootUri: null,
			workspaceFolders: [{ uri: pathToFileURL(root).href, name: "w" }],
			capabilities: {},
			initializationOptions: {
				...(session ? { typingsChannel: { session, directory, secret } } : {}),
				...(quiet ? { typingsNotification: false } : {}),
			},
		});
		await client.sendNotification("initialized", {});
		await indexed;

		const exited = new Promise<number | null>((resolve) =>
			child.once("exit", resolve),
		);
		const server = {
			child: child as ChildProcess,
			notified,
			client,
			stop: async () => {
				if (child.exitCode === null && child.signalCode === null) {
					await client.sendRequest("shutdown");
					await client.sendNotification("exit");
					await exited;
				}
				client.dispose();
			},
			kill: async () => {
				child.kill("SIGKILL");
				await exited;
				client.dispose();
			},
		};
		running.push(server);
		return server;
	};

	/** A tsserver with the standalone plugin of a session, both scripts open. */
	const startEditor = (session: string) => {
		write(
			`probe/node_modules/tz-${session}/index.js`,
			`module.exports = require(${JSON.stringify(PLUGIN)})(${JSON.stringify({ session, directory, secret })});`,
		);
		const tsserver = new TsServer(at("probe"), `tz-${session}`);
		tsserver.send("open", { file: at(lwc) });
		tsserver.send("open", { file: at(otherLwc) });
		const hover = async (file: string, needle: string): Promise<string> => {
			// A script of a removed project is still open in the editor.
			const text = fs.existsSync(at(file))
				? fs.readFileSync(at(file), "utf8")
				: otherScript;
			const before = text.slice(0, text.indexOf(needle) + 1).split("\n");
			const { body } = await tsserver.ask("quickinfo", {
				file: at(file),
				line: before.length,
				offset: (before.at(-1)?.length ?? 0) + 1,
			});
			return body?.displayString ?? "";
		};
		const editor = {
			tsserver,
			hover,
			stop: async () => tsserver.dispose(),
		};
		running.push(editor);
		return editor;
	};

	const until = async (probe: () => Promise<boolean>, what: string) => {
		const end = Date.now() + 10_000;
		while (!(await probe())) {
			if (Date.now() > end) {
				throw new Error(`timed out: ${what}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	};
	const types = (
		editor: ReturnType<typeof startEditor>,
		pattern: RegExp,
		file = lwc,
		needle = "greet({",
	) =>
		until(
			async () => pattern.test(await editor.hover(file, needle)),
			`${pattern}`,
		);

	/** Every file below the workspace that was generated, which none may be. */
	const generated = () =>
		(fs.readdirSync(root, { recursive: true }) as string[]).filter(
			(file) =>
				!file.startsWith("probe") &&
				/\.tatzeroko-virtual|\.d\.ts(\.map)?$/.test(file),
		);

	/** The sockets or pipes servers are listening on, or left behind. */
	const endpoints = () =>
		isWindows
			? fs
					.readdirSync("\\\\.\\pipe\\")
					.filter((name) => name.startsWith("tatzeroko-"))
			: fs.readdirSync(directory);

	beforeAll(() => {
		directory = fs.mkdtempSync(
			isWindows ? path.join(os.tmpdir(), "tz e2e ") : "/tmp/tz-e2e-",
		);
	});
	afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));
	const workspace = () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ch ø ")));
		const manifest = '{"packageDirectories":[{"path":"force-app"}]}';
		write("app/sfdx-project.json", manifest);
		write("app/force-app/classes/Greeter.cls", apex("String name"));
		write(
			"app/force-app/labels/CustomLabels.labels-meta.xml",
			label("Welcome"),
		);
		write(lwc, script);
		write("other/sfdx-project.json", manifest);
		write(
			"other/force-app/classes/Other.cls",
			"public class Other {\n\t@AuraEnabled public static Integer count() { return 1; }\n}\n",
		);
		write(otherLwc, otherScript);
		write(
			"jsconfig.json",
			'{"compilerOptions":{"checkJs":true,"types":[]},"include":["*/force-app/**/*.js"]}',
		);
	};
	afterEach(async () => {
		for (const process_ of running.splice(0).reverse()) {
			await process_.stop();
		}
		fs.rmSync(root, { recursive: true, force: true });
	});

	// An editor may log a notification it does not read, declarations and all.
	it("sends no typings notification to a client that declines it", async () => {
		workspace();
		const quiet = await startServer("quiet", true);
		const editor = startEditor("quiet");
		await types(editor, /Promise<.*Row>/);
		expect(quiet.notified).not.toContain("tatzeroko/typings");
		await editor.stop();
		await quiet.stop();
	});

	it("types imports, keeps projects apart, leads to disk and writes nothing", async () => {
		workspace();
		const editor = startEditor("one");
		// The editor may start first.
		expect(await editor.hover(lwc, "greet({")).not.toContain("Promise");
		await startServer("one");
		await types(editor, /name\?: string/);
		await types(editor, /string/, lwc, "welcome;");
		await types(editor, /Promise<number>/, otherLwc, "count();");
		// Greeter is of a project the other one does not depend on.
		expect(await editor.hover(otherLwc, "greet();")).not.toContain("Promise");

		const lines = script.split("\n");
		// From every place in the script, definitions are on disk.
		const virtual = new Set<string>();
		for (const [index, text] of lines.entries()) {
			for (let offset = 1; offset <= text.length; offset++) {
				for (const command of ["definition", "typeDefinition"]) {
					const { body } = await editor.tsserver.ask(command, {
						file: at(lwc),
						line: index + 1,
						offset,
					});
					for (const { file } of body ?? []) {
						// TypeScript's own library, for built-in types, is on disk too.
						if (!fs.existsSync(file)) {
							virtual.add(`${command} ${index + 1}:${offset} ${file}`);
						}
					}
				}
			}
		}
		expect([...virtual]).toEqual([]);
		const { body } = await editor.tsserver.ask("definition", {
			file: at(lwc),
			line: 3,
			offset: 1,
		});
		expect(body.map((d: { file: string }) => path.basename(d.file))).toEqual([
			"Greeter.cls",
		]);
		expect(generated()).toEqual([]);
	}, 60_000);

	it("answers every kind of import with places on disk", async () => {
		workspace();
		const app = "app/force-app";
		write(
			`${app}/objects/Thing__c/Thing__c.object-meta.xml`,
			"<CustomObject><label>Thing</label></CustomObject>",
		);
		write(
			`${app}/objects/Thing__c/fields/Title__c.field-meta.xml`,
			"<CustomField><fullName>Title__c</fullName><type>Text</type></CustomField>",
		);
		write(
			`${app}/customPermissions/Can.customPermission-meta.xml`,
			"<CustomPermission><label>Can</label></CustomPermission>",
		);
		write(
			`${app}/staticresources/logo.resource-meta.xml`,
			"<StaticResource><contentType>image/png</contentType></StaticResource>",
		);
		write(
			`${app}/messageChannels/Ping.messageChannel-meta.xml`,
			"<LightningMessageChannel><masterLabel>Ping</masterLabel></LightningMessageChannel>",
		);
		write(
			`${app}/classes/Store.cls`,
			"public class Store {\n\t@AuraEnabled(cacheable=true) public static List<Box> boxes() { return null; }\n\t@AuraEnabled public static Thing__c thing() { return null; }\n\tpublic class Box { @AuraEnabled public Integer size; }\n}\n",
		);
		const lines = [
			'import boxes from "@salesforce/apex/Store.boxes";',
			'import thing from "@salesforce/apex/Store.thing";',
			'import THING from "@salesforce/schema/Thing__c";',
			'import TITLE from "@salesforce/schema/Thing__c.Title__c";',
			'import can from "@salesforce/customPermission/Can";',
			'import logo from "@salesforce/resourceUrl/logo";',
			'import PING from "@salesforce/messageChannel/Ping__c";',
			"THING.objectApiName; TITLE.fieldApiName; TITLE.objectApiName; can; logo; PING;",
			"thing().then((record) => [record.Title__c, record.other, record]);",
			"boxes().then((list) => list[0].size);",
			"export default class All {",
			"\t@wire(boxes) wired;",
			"\t@wire(boxes) handle(result) { result.data; result.error; }",
			"}",
			"const adapter = new boxes(() => {});",
			"adapter.connect(); adapter.update({}); adapter.disconnect();",
			"",
		];
		const file = write(`${app}/lwc/all/all.js`, lines.join("\n"));
		await startServer("all");
		const editor = startEditor("all");
		editor.tsserver.send("open", { file });
		await types(editor, /Box/, `${app}/lwc/all/all.js`, "boxes().then");

		const targets = async (command: string, line: number, needle: string) => {
			const { body } = await editor.tsserver.ask(command, {
				file,
				line,
				offset: lines[line - 1].indexOf(needle) + 1,
			});
			return (body ?? []).map((d: { file: string }) => path.basename(d.file));
		};
		const virtual = new Set<string>();
		for (const [index, text] of lines.entries()) {
			for (let offset = 1; offset <= text.length; offset++) {
				for (const command of [
					"definition",
					"definitionAndBoundSpan",
					"typeDefinition",
					"implementation",
				]) {
					const { body } = await editor.tsserver.ask(command, {
						file,
						line: index + 1,
						offset,
					});
					for (const target of body?.definitions ?? body ?? []) {
						if (!fs.existsSync(target.file)) {
							virtual.add(
								`${command} ${index + 1}:${offset} ${path.basename(target.file)}`,
							);
						}
					}
				}
			}
		}
		expect([...virtual]).toEqual([]);

		// What has a place in Apex or metadata still leads there.
		const object = "Thing__c.object-meta.xml";
		expect(await targets("definition", 8, "objectApiName")).toEqual([object]);
		expect(await targets("typeDefinition", 8, "THING")).toEqual([object]);
		expect(await targets("definition", 3, "@salesforce")).toEqual([object]);
		expect(await targets("definition", 1, "@salesforce")).toEqual([
			"Store.cls",
		]);
		expect(await targets("definition", 10, "size")).toEqual(["Store.cls"]);
		// The list is also TypeScript's own Array.
		expect(await targets("typeDefinition", 10, "list[0]")).toContain(
			"Store.cls",
		);
		// What has none answers nothing.
		expect(await targets("definition", 13, "data")).toEqual([]);
		expect(await targets("definition", 16, "connect")).toEqual([]);
		expect(generated()).toEqual([]);
	}, 60_000);

	it("follows unsaved Apex and changed metadata", async () => {
		workspace();
		const server = await startServer("edits");
		const editor = startEditor("edits");
		await types(editor, /name\?: string/);

		const uri = pathToFileURL(at("app/force-app/classes/Greeter.cls")).href;
		await server.client.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri,
				languageId: "apex",
				version: 1,
				text: apex("String name"),
			},
		});
		await server.client.sendNotification("textDocument/didChange", {
			textDocument: { uri, version: 2 },
			contentChanges: [{ text: apex("Integer times") }],
		});
		await types(editor, /times\?: number/);

		const labels = at("app/force-app/labels/CustomLabels.labels-meta.xml");
		fs.writeFileSync(labels, label("Farewell"));
		write(lwc, script.replace("c.Welcome", "c.Farewell"));
		editor.tsserver.send("reload", { file: at(lwc), tmpfile: at(lwc) });
		await server.client.sendNotification("workspace/didChangeWatchedFiles", {
			changes: [{ uri: pathToFileURL(labels).href, type: 2 }],
		});
		await types(editor, /string/, lwc, "welcome;");
	}, 60_000);

	it("recovers whichever side restarts, and drops what is gone", async () => {
		workspace();
		let server = await startServer("restart");
		let editor = startEditor("restart");
		await types(editor, /name\?: string/);

		await editor.stop();
		editor = startEditor("restart");
		await types(editor, /name\?: string/);

		await server.stop();
		expect(endpoints()).toEqual([]);
		// A stopped server's types stay.
		expect(await editor.hover(lwc, "greet({")).toContain("name?: string");
		write("app/force-app/classes/Greeter.cls", apex("Boolean loud"));
		server = await startServer("restart");
		await types(editor, /loud\?: boolean/);

		await server.kill();
		// A killed server's socket stays; its pipe goes with the process.
		const [left = "none"] = endpoints();
		expect(endpoints()).toHaveLength(isWindows ? 0 : 1);
		fs.rmSync(at("other"), { recursive: true });
		await startServer("restart");
		expect(endpoints()).not.toContain(left);
		await until(
			async () =>
				!(await editor.hover(otherLwc, "count();")).includes("Promise"),
			"removed project",
		);
		await types(editor, /loud\?: boolean/);
	}, 60_000);

	it("connects a server only to its own session, and none unless asked", async () => {
		workspace();
		await startServer(undefined);
		expect(endpoints()).toEqual([]);

		const mine = await startServer("mine");
		const theirs = await startServer("theirs");
		const editor = startEditor("mine");
		await types(editor, /name\?: string/);

		// The other session's unsaved edit must not reach this editor.
		const uri = pathToFileURL(at("app/force-app/classes/Greeter.cls")).href;
		const open = (server: typeof mine, text: string) =>
			server.client.sendNotification("textDocument/didOpen", {
				textDocument: { uri, languageId: "apex", version: 1, text },
			});
		await open(theirs, apex("Integer secret"));
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(await editor.hover(lwc, "greet({")).toContain("name?: string");
		await open(mine, apex("Integer times"));
		await types(editor, /times\?: number/);
	}, 60_000);
});

describe.runIf(process.platform === "win32")("typings pipe", () => {
	it("sends nothing to a reader without the secret, and ends with the channel", async () => {
		const secret = randomBytes(32).toString("hex");
		const session = `pipe ${randomBytes(4).toString("hex")}`;
		const channel = createTypingsChannel({ session, secret }, () => {});
		channel?.publish([
			{ root: "c:/w", modules: {}, files: {}, declarations: {} },
		]);
		const pipes = () => openChannelFolder({ session, secret })?.sockets() ?? [];
		try {
			const [pipe] = pipes();
			expect(pipe).toBeDefined();
			for (const hello of ["", '{"nonce":"a"}\n']) {
				const socket = net.connect(pipe);
				let received = "";
				socket.on("error", () => {});
				socket.on("data", (data) => {
					received += data;
				});
				socket.write(hello);
				await new Promise((resolve) => setTimeout(resolve, 500));
				socket.destroy();
				expect(received).toBe("");
			}
		} finally {
			channel?.close();
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pipes()).toEqual([]);
	});

	it("is off with a short secret", () => {
		const messages: string[] = [];
		expect(
			createTypingsChannel({ session: "s", secret: "short" }, (message) =>
				messages.push(message),
			),
		).toBeUndefined();
		expect(messages).toEqual([expect.not.stringContaining("short")]);
	});
});

describe.skipIf(process.platform === "win32")(
	"typings endpoint ownership",
	() => {
		it("leaves a non-socket occupying the current process path alone", () => {
			const directory = fs.mkdtempSync("/tmp/tz ch ø-");
			try {
				const options = { session: "one", directory };
				const socket = openChannelFolder(options)?.socketOf(process.pid);
				if (!socket) {
					throw new Error("missing socket path");
				}
				fs.writeFileSync(socket, "keep");
				const messages: string[] = [];
				expect(
					createTypingsChannel(options, (message) => messages.push(message)),
				).toBeUndefined();
				expect(messages).toEqual([expect.stringContaining("occupied")]);
				expect(fs.readFileSync(socket, "utf8")).toBe("keep");
			} finally {
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});
	},
);
