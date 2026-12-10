// Records what core's TypeScript lexer answers for each conformance input,
// as `<input>.tokens`: one `kind start end` line per token, then one
// `doc next start end` line per block comment. Cargo's tests compare the
// Rust lexer with these files; rerun this when core's lexer changes.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { tokenize } = require("@tatzeroko/core/dist/apex/lexer.js");
const folder = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"conformance",
	"lexer",
);

for (const name of readdirSync(folder).filter(
	(file) => file.endsWith(".apex") || file.endsWith(".cls"),
)) {
	const tokens = tokenize(readFileSync(join(folder, name), "utf8"));
	const lines = [];
	for (let i = 0; i < tokens.count; i++) {
		lines.push(`${tokens.kind[i]} ${tokens.start[i]} ${tokens.end[i]}`);
	}
	for (let i = 0; i < tokens.docs.length; i += 3) {
		lines.push(
			`doc ${tokens.docs[i]} ${tokens.docs[i + 1]} ${tokens.docs[i + 2]}`,
		);
	}
	writeFileSync(
		join(folder, `${name}.tokens`),
		lines.map((line) => `${line}\n`).join(""),
	);
}
