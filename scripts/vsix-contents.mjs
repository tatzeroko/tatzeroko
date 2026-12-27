// What scripts/package-vsix.mjs puts in a VSIX: the runtime bundles, the
// notices of the third-party code inside them, and which files a VSIX must
// and must not hold.
import {
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { STD_NOTICES_FILE } from "./rust-notices.mjs";

// esbuild is the extension's development dependency; the root has none.
const esbuild = createRequire(
	new URL("../packages/tatzeroko-vscode/package.json", import.meta.url),
)("esbuild");

/** The notices file, at the root of the VSIX. */
export const NOTICES_FILE = "ThirdPartyNotices.txt";

/**
 * The first-party packages installed in the VSIX and the entries bundled in
 * each, at the paths they are loaded from: tsserver loads the plugin by its
 * package name from the extension's node_modules, and the server finds its
 * engine relative to its own folder.
 */
export const BUNDLED_PACKAGES = {
	"@tatzeroko/language-server": ["dist/index.js", "dist/org-sync.js"],
	"@tatzeroko/typescript-plugin": ["dist/index.js"],
};

const LICENCE_PATTERN = /^(licen[cs]e|copying)([._-].*)?$/i;
const NOTICE_PATTERN = /^(notice|third-?party-?notices)([._-].*)?$/i;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/**
 * Replaces a file of the deployed copy. `pnpm deploy` may hard link it to the
 * checkout's own, which writing in place would change too.
 */
const replaceFile = (file, content) => {
	rmSync(file, { force: true });
	writeFileSync(file, content);
};

/** The folder of the package that holds `file`, if it is an installed one. */
const packageFolderOf = (file) => {
	const parts = file.split(path.sep);
	const at = parts.lastIndexOf("node_modules");
	if (at < 0) return undefined;
	const length = parts[at + 1]?.startsWith("@") ? 3 : 2;
	return parts.slice(0, at + length).join(path.sep);
};

/**
 * The installed third-party packages whose code is in a bundle, from esbuild's
 * metafile, whose paths are relative to `base`.
 */
export const bundledPackageFolders = (metafile, base) => {
	const folders = new Set();
	for (const output of Object.values(metafile.outputs)) {
		for (const input of Object.keys(output.inputs)) {
			// esbuild's own virtual modules, such as `(disabled):crypto`.
			if (input.startsWith("(") || input.startsWith("<")) continue;
			const folder = packageFolderOf(path.resolve(base, input));
			if (folder === undefined) continue;
			if (readJson(path.join(folder, "package.json")).name in BUNDLED_PACKAGES)
				continue;
			folders.add(folder);
		}
	}
	return [...folders];
};

/**
 * The notices text for the packages in `folders`, one section for each name and
 * version, and those names. Throws for a package that ships no licence text.
 */
export const thirdPartyNotices = (folders) => {
	const sections = new Map();
	const missing = [];
	for (const folder of folders) {
		const manifest = readJson(path.join(folder, "package.json"));
		const id = `${manifest.name}@${manifest.version}`;
		const files = readdirSync(folder, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name)
			.sort();
		const licences = files.filter((file) => LICENCE_PATTERN.test(file));
		const texts = [
			...licences,
			...files.filter((file) => NOTICE_PATTERN.test(file)),
		].map((file) =>
			readFileSync(path.join(folder, file), "utf8")
				.replace(/\r\n/g, "\n")
				.trim(),
		);
		if (licences.length === 0 || texts[0] === "") {
			missing.push(id);
			continue;
		}
		sections.set(id, [
			id,
			...(typeof manifest.license === "string"
				? [`License: ${manifest.license}`]
				: []),
			"",
			texts.join("\n\n"),
		]);
	}
	if (missing.length > 0) {
		throw new Error(
			`no licence text for bundled packages: ${missing.sort().join(", ")}`,
		);
	}
	const names = [...sections.keys()].sort();
	const rule = "-".repeat(72);
	const text = [
		"Third-party software bundled into the JavaScript of this extension.",
		...names.map((id) => [rule, ...sections.get(id)].join("\n")),
	].join("\n\n");
	return { names, text: `${text}\n` };
};

/**
 * Bundles the first-party packages of the deployed extension in `copy` into
 * single files, then removes everything they no longer load: every other
 * installed package, their other modules and their declared dependencies.
 * Returns the folders of the packages now inside those bundles, which stay
 * until the caller has read them and calls `remove`.
 *
 * Not minified, and no source maps: a stack trace in a user's log then names
 * the function and, by esbuild's comments, the module; minifying would save
 * little of a VSIX that is mostly the engine.
 */
export const bundleRuntime = async (copy) => {
	const root = realpathSync(copy);
	const folders = new Set();
	for (const [name, entries] of Object.entries(BUNDLED_PACKAGES)) {
		const folder = path.join(root, "node_modules", name);
		for (const entry of entries) {
			const file = path.join(folder, entry);
			const result = await esbuild.build({
				absWorkingDir: root,
				entryPoints: [file],
				outfile: file,
				allowOverwrite: true,
				write: false,
				bundle: true,
				platform: "node",
				format: "cjs",
				target: "node18",
				metafile: true,
				logLevel: "warning",
			});
			// Such as a require esbuild cannot follow, which would now fail.
			if (result.warnings.length > 0) {
				throw new Error(`bundling ${name}/${entry} warned: see above`);
			}
			replaceFile(file, result.outputFiles[0].contents);
			for (const found of bundledPackageFolders(result.metafile, root)) {
				folders.add(found);
			}
		}
	}
	return {
		folders: [...folders],
		remove: () => removeUnbundled(root),
	};
};

/** Leaves only the bundled packages, and in their `dist` only the bundles. */
const removeUnbundled = (root) => {
	const modules = path.join(root, "node_modules");
	const kept = new Set(Object.keys(BUNDLED_PACKAGES));
	for (const name of readdirSync(modules)) {
		if (name !== "@tatzeroko") {
			rmSync(path.join(modules, name), { recursive: true, force: true });
		}
	}
	for (const name of readdirSync(path.join(modules, "@tatzeroko"))) {
		if (!kept.has(`@tatzeroko/${name}`)) {
			rmSync(path.join(modules, "@tatzeroko", name), {
				recursive: true,
				force: true,
			});
		}
	}
	for (const [name, entries] of Object.entries(BUNDLED_PACKAGES)) {
		const folder = path.join(modules, name);
		const dist = path.join(folder, "dist");
		for (const file of readdirSync(dist)) {
			if (!entries.includes(`dist/${file}`)) {
				rmSync(path.join(dist, file), { recursive: true, force: true });
			}
		}
		// vsce asks npm for the dependency tree, which must not name what is gone.
		const manifest = readJson(path.join(folder, "package.json"));
		manifest.dependencies = undefined;
		manifest.devDependencies = undefined;
		manifest.scripts = undefined;
		replaceFile(
			path.join(folder, "package.json"),
			`${JSON.stringify(manifest, null, "\t")}\n`,
		);
	}
};

/** Files the extension loads at run time, or must ship, missing from `listing`. */
export const missingFiles = (listing, artifacts) =>
	[
		"package.json",
		"dist/extension.js",
		NOTICES_FILE,
		STD_NOTICES_FILE,
		"node_modules/@tatzeroko/language-server/bin/server.js",
		"node_modules/@tatzeroko/language-server/bin/org-sync.js",
		...Object.entries(BUNDLED_PACKAGES).flatMap(([name, entries]) =>
			["package.json", ...entries].map(
				(file) => `node_modules/${name}/${file}`,
			),
		),
		...artifacts.map((file) => `artifacts/${file}`),
	].filter((file) => !listing.includes(file));

/**
 * Files in `listing` that do not belong in a VSIX holding `artifacts`: sources,
 * maps and build configuration, a package the bundles replace, and any addon
 * but its own.
 */
export const unwantedFiles = (listing, artifacts) =>
	listing.filter(
		(file) =>
			/^(src|test-fixtures|scripts|out)\/|\.map$|\.ts$|\.meta\.json$/.test(
				file,
			) ||
			// The extension's own build, lint and test configuration.
			/^(esbuild\.mjs|biome\.json|tsconfig[^/]*\.json)$/.test(file) ||
			(file.startsWith("node_modules/") &&
				!Object.keys(BUNDLED_PACKAGES).some((name) =>
					file.startsWith(`node_modules/${name}/`),
				)) ||
			(file.endsWith(".node") &&
				!artifacts.some((artifact) => file === `artifacts/${artifact}`)),
	);
