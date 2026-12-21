import { defineWorkspace } from "vitest/config";

/** The semantic suite runs once on each build; the others load both. */
export default defineWorkspace([
	{ test: { name: "bindings", include: ["test/*.test.ts"] } },
	...["native", "wasm"].map((build) => ({
		test: {
			name: `semantic-${build}`,
			include: ["test/semantic/*.test.ts"],
			env: { TATZEROKO_BUILD: build },
		},
	})),
]);
