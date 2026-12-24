import * as assert from "node:assert";
import {
	AREA_IMPLEMENTATIONS,
	probeImplementations,
	probeTypeHierarchy,
	readyStatus,
	SHAPE_IMPLEMENTATIONS,
	SQUARE_HIERARCHY,
} from "../apex-features";

// Without Salesforce's extensions, Tatzeroko's are the only Apex answers.
suite(
	"Apex type hierarchy and implementations, Salesforce's Apex extension absent",
	() => {
		test("prepares a type and lists its supertypes, with containers", async function () {
			this.timeout(120_000);
			await readyStatus();
			assert.deepStrictEqual(
				await probeTypeHierarchy("Square extends"),
				SQUARE_HIERARCHY,
			);
		});

		test("lists the subtypes of a type, from a use", async function () {
			this.timeout(60_000);
			const hierarchy = await probeTypeHierarchy("Shape shape");
			assert.deepStrictEqual(hierarchy.prepared, [
				"Interface Shape (NavigationProbe) NavigationProbe.cls:5",
			]);
			assert.deepStrictEqual(hierarchy.subtypes, [
				"Class Square (NavigationProbe) NavigationProbe.cls:13",
			]);
		});

		test("goes to the classes implementing an interface", async function () {
			this.timeout(60_000);
			assert.deepStrictEqual(
				await probeImplementations("Shape {"),
				SHAPE_IMPLEMENTATIONS,
			);
		});

		test("goes to the methods implementing an interface method", async function () {
			this.timeout(60_000);
			assert.deepStrictEqual(
				await probeImplementations("area()"),
				AREA_IMPLEMENTATIONS,
			);
		});
	},
);
