// Helpers for release.yml's npm release.
//
//   node scripts/release-npm.mjs plan
//     Prints, as JSON, the public workspace packages whose version is not yet
//     on npm: [{ "name", "folder", "version", "tag" }]. An empty list means
//     there is nothing to publish.
//
//   node scripts/release-npm.mjs notes <package folder> <version>
//     Prints that version's section of the package's CHANGELOG.md, without
//     its heading, as the GitHub release's notes.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");

/** Public packages of the workspace, in a stable order. */
function publicPackages() {
	const packages = [];
	for (const entry of readdirSync(path.join(repo, "packages")).sort()) {
		const folder = path.join("packages", entry);
		const manifest = JSON.parse(
			readFileSync(path.join(repo, folder, "package.json"), "utf8"),
		);
		if (manifest.private !== true) {
			packages.push({ name: manifest.name, folder, version: manifest.version });
		}
	}
	return packages;
}

/**
 * Whether npm has this version. Only "not found" means no; any other failure
 * stops the release rather than being taken for an unpublished version.
 */
function isPublished(name, version) {
	try {
		execFileSync("npm", ["view", `${name}@${version}`, "version", "--json"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return true;
	} catch (error) {
		if (/\bE404\b/.test(String(error.stderr))) {
			return false;
		}
		throw error;
	}
}

function plan() {
	const unpublished = publicPackages()
		.filter(({ name, version }) => !isPublished(name, version))
		.map((pkg) => ({ ...pkg, tag: `${pkg.name}@${pkg.version}` }));
	console.log(JSON.stringify(unpublished));
}

function notes(folder, version) {
	const changelog = readFileSync(
		path.join(repo, folder, "CHANGELOG.md"),
		"utf8",
	);
	const lines = changelog.split("\n");
	const start = lines.indexOf(`## ${version}`);
	if (start < 0) {
		throw new Error(`${folder}/CHANGELOG.md has no "## ${version}" section`);
	}
	let end = lines.findIndex(
		(line, index) => index > start && line.startsWith("## "),
	);
	if (end < 0) {
		end = lines.length;
	}
	console.log(
		lines
			.slice(start + 1, end)
			.join("\n")
			.trim(),
	);
}

const [command, ...args] = process.argv.slice(2);
if (command === "plan" && args.length === 0) {
	plan();
} else if (command === "notes" && args.length === 2) {
	notes(args[0], args[1]);
} else {
	console.error(
		"usage: release-npm.mjs plan | release-npm.mjs notes <package folder> <version>",
	);
	process.exit(2);
}
