// Checks that the Marketplace lists a version of the extension for every
// VSIX in a release folder: each platform's and the universal one (listed
// without a target). Reads the public gallery through the pinned vsce, with
// no credentials. The gallery can lag a publish by minutes, so it asks
// again, a bounded number of times, before it reports what is missing.
//
//   node scripts/check-marketplace.mjs <vsix folder> <version> [attempts]
//
// `vsce publish --skip-duplicate` treats every 409 from the Marketplace as
// "already published" and exits 0, so a refused upload would pass unseen
// without this check.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** Seconds between two reads of the gallery. */
const RETRY_SECONDS = 30;
/** Reads before reporting, by default: about ten minutes. */
const DEFAULT_ATTEMPTS = 20;
/** How the comparison names the VSIX published without a target. */
const UNIVERSAL = "universal";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const extensionFolder = path.join(repositoryRoot, "packages/tatzeroko-vscode");
const vsce = path.join(extensionFolder, "node_modules/.bin/vsce");

const [folder, version, attemptsArg] = process.argv.slice(2);
if (!folder || !/^\d+\.\d+\.\d+$/.test(version ?? "")) {
	console.error(
		"usage: check-marketplace.mjs <vsix folder> <version> [attempts]",
	);
	process.exit(2);
}
const attempts = Number(attemptsArg ?? DEFAULT_ATTEMPTS);

const manifest = JSON.parse(
	readFileSync(path.join(extensionFolder, "package.json"), "utf8"),
);
const extensionId = `${manifest.publisher}.${manifest.name}`;
const expected = readdirSync(folder)
	.map((name) => /^tatzeroko-vscode-(.+)\.vsix$/.exec(name)?.[1])
	.filter((target) => target !== undefined)
	.sort();
if (!expected.includes(UNIVERSAL)) {
	console.error(`${folder} holds no universal VSIX`);
	process.exit(2);
}

/** The targets the gallery lists for the version; a version without one is universal. */
const listedTargets = () => {
	const extension = JSON.parse(
		execFileSync(vsce, ["show", extensionId, "--json"], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		}),
	);
	return (extension.versions ?? [])
		.filter((entry) => entry.version === version)
		.map((entry) => entry.targetPlatform ?? UNIVERSAL);
};

let missing = expected;
for (let attempt = 1; attempt <= attempts; attempt++) {
	try {
		const listed = new Set(listedTargets());
		missing = expected.filter((target) => !listed.has(target));
		if (missing.length === 0) {
			console.log(`${extensionId} ${version}: ${expected.join(", ")}`);
			process.exit(0);
		}
		console.log(`attempt ${attempt}: ${version} lacks ${missing.join(", ")}`);
	} catch (error) {
		// A failed read is not a missing package; ask again.
		console.log(
			`attempt ${attempt}: cannot read the gallery: ${error.message}`,
		);
	}
	if (attempt < attempts) {
		await sleep(RETRY_SECONDS * 1000);
	}
}
console.error(
	`::error::the Marketplace does not list ${extensionId} ${version} for ${missing.join(", ")}; see docs/releasing.md, "A partial publication"`,
);
process.exit(1);
