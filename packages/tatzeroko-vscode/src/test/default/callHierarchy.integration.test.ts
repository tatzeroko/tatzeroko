import * as assert from "node:assert";
import {
	MEASURE_CALLS,
	probeOutgoingCalls,
	readyStatus,
} from "../apex-features";

// Without Salesforce's extensions, Tatzeroko's are the only Apex answers.
suite("Apex call hierarchy, Salesforce's Apex extension absent", () => {
	test("prepares a method and lists what it calls, with what may run instead", async function () {
		this.timeout(120_000);
		await readyStatus();
		assert.deepStrictEqual(await probeOutgoingCalls("measure("), MEASURE_CALLS);
	});

	test("prepares a method from a call", async function () {
		this.timeout(60_000);
		const calls = await probeOutgoingCalls("helper(shape");
		assert.deepStrictEqual(calls.prepared, [
			"Method helper (NavigationProbe · (Integer)) NavigationProbe.cls:24",
		]);
		assert.deepStrictEqual(calls.outgoing, []);
	});
});
