import { defineWorkspace } from "vitest/config";

/**
 * The semantic suite runs once on each build; the others load both. `faults`
 * needs the fault-injection build (`build:rust --fault-injection`).
 */
export default defineWorkspace([
	{ test: { name: "bindings", include: ["test/*.test.ts"] } },
	{ test: { name: "faults", include: ["test/faults/*.test.ts"] } },
	...["native", "wasm"].map((build) => ({
		test: {
			name: `semantic-${build}`,
			include: ["test/semantic/*.test.ts"],
			env: { TATZEROKO_BUILD: build },
		},
	})),
]);
