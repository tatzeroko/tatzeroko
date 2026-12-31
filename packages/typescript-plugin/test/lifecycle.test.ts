import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeMessage, openChannelFolder } from "../src/channel/protocol";
import type { ProjectTypings } from "../src/virtual-files";
import { TsServer } from "./tsserver-process";

const packageRoot = path.resolve(__dirname, "..");

/**
 * Declarations must reach every script however they arrive and whatever
 * tsserver's projects are doing then. Each revision declares its own literal
 * type, so an answer names the revision it was given from.
 *
 * `configurePlugin` is how VS Code and JetBrains deliver; the channel is how
 * editors on the standalone entry, such as Zed, do.
 */
const DELIVERIES = ["configurePlugin", "channel"] as const;

/**
 * The projects tsserver puts a script in: one of its jsconfig.json, or else an
 * inferred one, which it keeps and reuses after its last script closes.
 */
const PROJECT_KINDS = ["configured", "inferred", "inferred per root"] as const;

/** A workspace's declarations: module name to the literal type it exports. */
type Declarations = Record<string, string>;

const FIND = "@salesforce/apex/Ctl.find";
const LATE = "@salesforce/apex/Ctl.late";

const cases = DELIVERIES.flatMap((delivery) =>
	PROJECT_KINDS.map((kind) => ({ delivery, kind })),
).filter(
	({ delivery }) => delivery !== "channel" || process.platform !== "win32",
);

describe.each(cases)("$delivery with $kind projects", ({ delivery, kind }) => {
	let root: string;
	let directory: string | undefined;
	let server: TsServer;
	let channel: net.Server | undefined;
	let latest: ReadonlyArray<ProjectTypings> | undefined;
	const clients = new Set<net.Socket>();

	const at = (file: string) => path.join(root, file);
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
		return at(file);
	};
	const workspaceRoot = (workspace: string) =>
		at(workspace).replace(/\\/g, "/");
	const declarationFile = (workspace: string, module: string) =>
		`${workspaceRoot(workspace)}/.tatzeroko-virtual/apex/${module.split("/").at(-1)}.d.ts`;

	/** A script of a workspace that imports one module. */
	const script = (workspace: string, name = "main", module = FIND) => {
		if (kind === "configured") {
			write(
				`${workspace}/lwc/jsconfig.json`,
				'{"compilerOptions":{"target":"es2022","module":"esnext","types":[]},"include":["**/*"]}',
			);
		}
		return write(
			`${workspace}/lwc/${name}/${name}.js`,
			`import value from "${module}";\nvalue;\n`,
		);
	};
	const open = (file: string) => {
		server.send("open", {
			file,
			...(kind === "inferred per root" && {
				projectRootPath: path.dirname(path.dirname(path.dirname(file))),
			}),
		});
	};
	const close = (file: string) => {
		server.send("close", { file });
	};
	/** What the script's import is typed as: `any` where nothing declares it. */
	const typeOf = async (file: string): Promise<string> => {
		const { body } = await server.ask("quickinfo", {
			file,
			line: 2,
			offset: 1,
		});
		return /const value: (\S+)/.exec(body?.displayString ?? "")?.[1] ?? "any";
	};
	/**
	 * Waits until the script sees a type. A pushed configuration is applied
	 * once it is answered; a message on the channel has no answer to wait for.
	 */
	const sees = async (file: string, type: string) => {
		const expected = type === "any" ? "any" : `"${type}"`;
		if (delivery === "configurePlugin") {
			expect(await typeOf(file)).toBe(expected);
		} else {
			await vi.waitFor(async () => expect(await typeOf(file)).toBe(expected), {
				timeout: 5000,
			});
		}
	};
	/** The virtual files in the program of a script. */
	const virtualFilesOf = async (file: string): Promise<string[]> => {
		const { body } = await server.ask("projectInfo", {
			file,
			needFileNameList: true,
		});
		return body.fileNames
			.filter((name: string) => name.includes(".tatzeroko-virtual"))
			.map((name: string) => path.basename(name))
			.sort();
	};

	const push = (workspaces: Record<string, Declarations>) => {
		latest = Object.entries(workspaces).map(([workspace, declarations]) => ({
			root: workspaceRoot(workspace),
			modules: Object.fromEntries(
				Object.keys(declarations).map((module) => [
					module,
					declarationFile(workspace, module),
				]),
			),
			files: Object.fromEntries(
				Object.entries(declarations).map(([module, type]) => [
					declarationFile(workspace, module),
					`declare const value: "${type}";\nexport default value;\n`,
				]),
			),
		}));
		if (delivery === "configurePlugin") {
			server.send("configurePlugin", {
				pluginName: "@tatzeroko/typescript-plugin",
				configuration: { projects: latest },
			});
		} else {
			for (const client of clients) {
				client.write(encodeMessage(latest));
			}
		}
	};

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz lc ")));
		latest = undefined;
		const options =
			kind === "inferred per root"
				? ["--useInferredProjectPerProjectRoot"]
				: [];
		if (delivery === "configurePlugin") {
			fs.mkdirSync(at("probe/node_modules/@tatzeroko"), { recursive: true });
			fs.symlinkSync(
				packageRoot,
				at("probe/node_modules/@tatzeroko/typescript-plugin"),
				"junction",
			);
			server = new TsServer(at("probe"), undefined, options);
			return;
		}
		directory = fs.mkdtempSync("/tmp/tz-lc-");
		const session = "test:lifecycle";
		write(
			"probe/node_modules/tz-standalone/index.js",
			`module.exports = require(${JSON.stringify(path.join(packageRoot, "dist/standalone.js"))})(${JSON.stringify({ session, directory })});`,
		);
		const folder = openChannelFolder({ session, directory });
		channel = net.createServer((client) => {
			clients.add(client);
			client.on("error", () => {});
			client.on("close", () => clients.delete(client));
			// As the language server does: the latest, to whoever connects.
			if (latest) {
				client.write(encodeMessage(latest));
			}
		});
		await new Promise<void>((resolve) =>
			channel?.listen(folder?.socketOf(process.pid), resolve),
		);
		server = new TsServer(at("probe"), "tz-standalone", options);
	});

	afterEach(() => {
		server.dispose();
		for (const client of clients) {
			client.destroy();
		}
		channel?.close();
		channel = undefined;
		fs.rmSync(root, { recursive: true, force: true });
		if (directory) {
			fs.rmSync(directory, { recursive: true, force: true });
			directory = undefined;
		}
	});

	it("uses the latest of the updates sent before the first script", async () => {
		push({ w: { [FIND]: "r1" } });
		push({ w: { [FIND]: "r2" } });
		const file = script("w");
		open(file);
		await sees(file, "r2");
	}, 30000);

	it("uses updates sent while the first project is being built", async () => {
		const file = script("w");
		open(file);
		push({ w: { [FIND]: "r1" } });
		push({ w: { [FIND]: "r2", [LATE]: "l1" } });
		push({ w: { [FIND]: "r3", [LATE]: "l1" } });
		await sees(file, "r3");
	}, 30000);

	it("uses an update sent while every script is closed", async () => {
		const file = script("w");
		open(file);
		push({ w: { [FIND]: "r1" } });
		await sees(file, "r1");
		close(file);
		push({ w: { [FIND]: "r2" } });
		open(file);
		await sees(file, "r2");
	}, 30000);

	// New modules reload the projects, which removes one left without scripts.
	// The JetBrains TypeScript service opens and closes a file of its own first.
	it("uses an update sent after a reload removed the only project", async () => {
		const early = script("w", "early");
		open(early);
		close(early);
		push({ w: { [FIND]: "r1" } });
		push({ w: { [FIND]: "r2" } });
		const file = script("w");
		open(file);
		await sees(file, "r2");
	}, 30000);

	it("resolves a module added while every script is closed", async () => {
		const file = script("w", "main", LATE);
		open(file);
		push({ w: { [FIND]: "r1" } });
		await sees(file, "any");
		close(file);
		push({ w: { [FIND]: "r1", [LATE]: "l1" } });
		open(file);
		await sees(file, "l1");
	}, 30000);

	it("forgets a declaration removed while every script is closed", async () => {
		const file = script("w");
		const late = script("w", "late", LATE);
		open(file);
		open(late);
		push({ w: { [FIND]: "r1", [LATE]: "l1" } });
		await sees(late, "l1");
		close(file);
		close(late);
		push({ w: { [FIND]: "r1" } });
		open(late);
		await sees(late, "any");
		open(file);
		await sees(file, "r1");
		expect(await virtualFilesOf(file)).not.toContain("Ctl.late.d.ts");
	}, 30000);

	it("keeps each project's declarations its own", async () => {
		const first = script("w1");
		const second = script("w2");
		open(first);
		open(second);
		push({ w1: { [FIND]: "a1" }, w2: { [FIND]: "b1" } });
		await sees(first, "a1");
		await sees(second, "b1");
		close(second);
		push({ w1: { [FIND]: "a2" }, w2: { [FIND]: "b2" } });
		await sees(first, "a2");
		open(second);
		await sees(second, "b2");
		close(first);
		close(second);
		push({ w1: { [FIND]: "a3" }, w2: { [FIND]: "b3" } });
		open(second);
		await sees(second, "b3");
		open(first);
		await sees(first, "a3");
	}, 30000);

	it("stays current over repeated updates, reopening and reloads", async () => {
		const file = script("w");
		open(file);
		for (let revision = 0; revision < 12; revision++) {
			const closed = revision % 2 === 0;
			if (closed) {
				close(file);
			}
			if (revision % 3 === 0) {
				server.send("reloadProjects", {});
			}
			// Every fourth also changes the modules, which reloads projects.
			push({
				w: {
					[FIND]: `r${revision}`,
					...(revision % 4 < 2 && { [LATE]: "l1" }),
				},
			});
			if (closed) {
				open(file);
			}
			await sees(file, `r${revision}`);
		}
	}, 30000);
});
