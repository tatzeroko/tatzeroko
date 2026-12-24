import * as assert from "node:assert";
import {
	MEASURE_CALLS,
	probeCallHierarchy,
	readyStatus,
} from "../apex-features";

// Without Salesforce's extensions, Tatzeroko's are the only Apex answers.
suite("Apex call hierarchy, Salesforce's Apex extension absent", () => {
	test("prepares a method and lists what it calls, with what may run instead, and what calls it", async function () {
		this.timeout(120_000);
		await readyStatus();
		assert.deepStrictEqual(await probeCallHierarchy("measure("), MEASURE_CALLS);
	});

	test("prepares a method from a call", async function () {
		this.timeout(60_000);
		const calls = await probeCallHierarchy("helper(shape");
		assert.deepStrictEqual(calls.prepared, [
			"Method helper (NavigationProbe · (Integer)) NavigationProbe.cls:24",
		]);
		assert.deepStrictEqual(calls.outgoing, []);
		assert.deepStrictEqual(calls.incoming, [
			"Method measure (NavigationProbe) NavigationProbe.cls:21 <- 22",
		]);
	});

	test("lists a caller that may dispatch to a method through an interface", async function () {
		this.timeout(60_000);
		const calls = await probeCallHierarchy("area() {");
		assert.deepStrictEqual(calls.prepared, [
			"Method area (NavigationProbe.Square · ()) NavigationProbe.cls:14",
		]);
		assert.deepStrictEqual(calls.incoming, [
			"Method measure (possible: via NavigationProbe.Shape.area · NavigationProbe) NavigationProbe.cls:21 <- 22",
		]);
	});
});
