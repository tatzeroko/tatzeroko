// Checks files against a `sha256sum` list, on every runner (macOS has no
// sha256sum). Each file must be listed, under its base name, with the same
// SHA-256; with no files given, every listed file is checked.
//
//   node scripts/check-sha256.mjs <SHA256SUMS> [file...]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const [list, ...files] = process.argv.slice(2);
const expected = new Map(
	readFileSync(list, "utf8")
		.trim()
		.split("\n")
		.map((line) => {
			const [sha256, name] = line.split(/\s+\*?/);
			return [name, sha256];
		}),
);
const checked = files.length
	? files
	: [...expected.keys()].map((name) => path.join(path.dirname(list), name));
let failed = false;
for (const file of checked) {
	const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
	const wanted = expected.get(path.basename(file));
	if (actual !== wanted) {
		console.error(`${file}: ${actual}, listed ${wanted ?? "nowhere"}`);
		failed = true;
	} else {
		console.log(`${file}: OK`);
	}
}
process.exit(failed ? 1 : 0);
