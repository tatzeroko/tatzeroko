import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import esbuild from "esbuild";

/**
 * The Rust builds of packages/native, when `build:rust` made them, copied to
 * where the extension passes the language server to load them from. Without
 * them nothing about Apex is answered, and the status says so.
 */
const copyNativeArtifacts = () => {
	rmSync("artifacts", { recursive: true, force: true });
	if (existsSync("../native/artifacts")) {
		cpSync("../native/artifacts", "artifacts", { recursive: true });
	}
};

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: "esbuild-problem-matcher",

	setup(build) {
		build.onStart(() => {
			console.log("[watch] build started");
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(
					`    ${location.file}:${location.line}:${location.column}:`,
				);
			});
			console.log("[watch] build finished");
		});
	},
};

async function main() {
	copyNativeArtifacts();
	const ctx = await esbuild.context({
		entryPoints: ["src/extension.ts"],
		bundle: true,
		format: "cjs",
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		// scripts/package-vsix.mjs reads which packages went in.
		metafile: true,
		platform: "node",
		outfile: "dist/extension.js",
		external: ["vscode"],
		logLevel: "silent",
		plugins: [
			/* add to the end of plugins array */
			esbuildProblemMatcherPlugin,
		],
	});
	if (watch) {
		await ctx.watch();
	} else {
		const { metafile } = await ctx.rebuild();
		writeFileSync("dist/extension.meta.json", JSON.stringify(metafile));
		await ctx.dispose();
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
