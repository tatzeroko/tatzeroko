import * as vscode from "vscode";

/** Retries until `done` accepts a value, then returns the last value either way. */
export async function poll<T>(
	read: () => T | Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 60000,
): Promise<T> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (done(value) || Date.now() > end) {
			return value;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

export const hoverText = (hovers: ReadonlyArray<vscode.Hover>) =>
	hovers
		.flatMap((hover) => hover.contents)
		.map((content) => (typeof content === "string" ? content : content.value))
		.join("\n");

/** Runs a VS Code command, and gives its value or the error it threw. */
export const attempt = async <T>(command: string, ...args: unknown[]) => {
	try {
		return { value: await vscode.commands.executeCommand<T>(command, ...args) };
	} catch (error) {
		return { error: String(error).slice(0, 200) };
	}
};
