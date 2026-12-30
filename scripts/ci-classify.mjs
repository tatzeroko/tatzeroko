import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Return whether a pull request includes a file that needs code validation. */
export function needsCodeValidation(files) {
	if (files.length === 0) return true;
	return files.some(
		(file) => !file.endsWith(".md") && !file.startsWith("docs/"),
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const event = process.env.EVENT;
	let code = true;
	if (event === "pull_request") {
		const { BASE, HEAD } = process.env;
		if (!BASE || !HEAD)
			throw new Error("pull request base and head SHAs are required");
		const files = execFileSync(
			"git",
			["diff", "--name-only", `${BASE}...${HEAD}`],
			{
				encoding: "utf8",
			},
		);
		code = needsCodeValidation(files.split("\n").filter(Boolean));
	}

	process.stdout.write(`code=${code}\n`);
}
