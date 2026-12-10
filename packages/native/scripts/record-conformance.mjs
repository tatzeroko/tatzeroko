// Records what core answers for each conformance input, for Cargo's tests to
// compare the Rust crates with. Rerun when core's lexer or facts change.
//
// - `<input>.tokens`: one `kind start end` line per token of core's lexer,
//   then one `doc next start end` line per block comment.
// - `<input>.facts`: core's `extractApexFacts`, before interning and
//   exposure, in the line format `factsLines` writes (also written by
//   crates/tatzeroko-core/tests/facts_conformance.rs).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { extractApexFacts, SymbolPool } = require("@tatzeroko/core");
const { tokenize } = require("@tatzeroko/core/dist/apex/lexer.js");
const folder = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"conformance",
	"apex",
);

/** One line per type, member and the identifier set; strings that may hold anything as JSON. */
function factsLines(text) {
	const facts = extractApexFacts(text, new SymbolPool());
	const annotations = (list) =>
		list.map(({ name, args }) => `${name}(${JSON.stringify(args)})`).join(",");
	const lines = [];
	for (const type of facts.types) {
		lines.push(
			[
				"type",
				type.kind,
				type.name,
				type.outer ?? "-",
				type.offset,
				type.end,
				type.modifiers.join(","),
				annotations(type.annotations),
				type.superTypes.join(","),
			].join("|"),
		);
		for (const member of type.members) {
			lines.push(
				[
					"member",
					member.kind,
					member.name,
					member.type,
					member.offset,
					member.doc ? member.doc.join("-") : "-",
					member.modifiers.join(","),
					annotations(member.annotations),
					member.params.map(({ type, name }) => `${type} ${name}`).join(","),
				].join("|"),
			);
		}
	}
	const tokens = tokenize(text);
	const identifiers = new Set();
	for (let i = 0; i < tokens.count; i++) {
		if (tokens.kind[i] === 1) {
			identifiers.add(text.slice(tokens.start[i], tokens.end[i]).toLowerCase());
		}
	}
	// Sorted by UTF-16 code unit, which for ASCII identifiers is byte order.
	lines.push(`ids|${[...identifiers].sort().join(" ")}`);
	return lines;
}

function tokenLines(text) {
	const tokens = tokenize(text);
	const lines = [];
	for (let i = 0; i < tokens.count; i++) {
		lines.push(`${tokens.kind[i]} ${tokens.start[i]} ${tokens.end[i]}`);
	}
	for (let i = 0; i < tokens.docs.length; i += 3) {
		lines.push(
			`doc ${tokens.docs[i]} ${tokens.docs[i + 1]} ${tokens.docs[i + 2]}`,
		);
	}
	return lines;
}

const asFile = (lines) => lines.map((line) => `${line}\n`).join("");
for (const name of readdirSync(folder).filter(
	(file) => !/\.(tokens|facts)$/.test(file),
)) {
	const text = readFileSync(join(folder, name), "utf8");
	writeFileSync(join(folder, `${name}.tokens`), asFile(tokenLines(text)));
	writeFileSync(join(folder, `${name}.facts`), asFile(factsLines(text)));
}
