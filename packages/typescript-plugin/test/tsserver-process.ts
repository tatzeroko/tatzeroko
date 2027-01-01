import { type ChildProcess, spawn } from "node:child_process";

/** A real tsserver with a built plugin, as editors run it. */
export class TsServer {
	private readonly child: ChildProcess;
	private readonly waiting = new Map<number, (body: unknown) => void>();
	/** Open files of each `projectsUpdatedInBackground` event, as editors receive them. */
	readonly updates: string[][] = [];
	private buffer = "";
	private seq = 0;

	constructor(
		probe: string,
		plugin = "@tatzeroko/typescript-plugin",
		options: ReadonlyArray<string> = [],
	) {
		this.child = spawn(process.execPath, [
			// Another TypeScript version's, to check the plugin against it.
			process.env.TATZEROKO_TSSERVER ??
				require.resolve("typescript/lib/tsserver.js"),
			"--disableAutomaticTypingAcquisition",
			"--globalPlugins",
			plugin,
			"--pluginProbeLocations",
			probe,
			"--allowLocalPluginLoads",
			...options,
		]);
		this.child.stdout?.on("data", (chunk) => {
			this.buffer += chunk;
			const lines = this.buffer.split("\n");
			this.buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("{")) continue;
				const message = JSON.parse(line);
				if (
					message.type === "event" &&
					message.event === "projectsUpdatedInBackground"
				)
					this.updates.push(message.body.openFiles);
				if (message.type !== "response") continue;
				this.waiting.get(message.request_seq)?.(message);
			}
		});
	}

	send(command: string, args: unknown) {
		const seq = ++this.seq;
		const line = JSON.stringify({
			seq,
			type: "request",
			command,
			arguments: args,
		});
		this.child.stdin?.write(`${line}\n`);
		return seq;
	}

	// biome-ignore lint/suspicious/noExplicitAny: protocol bodies vary by command
	ask(command: string, args: unknown): Promise<any> {
		return new Promise((resolve) => {
			this.waiting.set(this.send(command, args), resolve);
		});
	}

	dispose() {
		this.child.kill();
	}
}
