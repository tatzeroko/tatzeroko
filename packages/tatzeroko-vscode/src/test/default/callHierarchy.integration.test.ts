import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	MEASURE_CALLS,
	navigationProbe,
	probeCallHierarchy,
	readyStatus,
} from "../apex-features";
import { poll } from "../support";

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

	// Last: it adds a class to this run's copy of the workspace, removed after.
	test("lists a row that says callers may be missing among incoming calls, for a caller in a class with a syntax error", async function () {
		this.timeout(120_000);
		const broken = path.join(
			path.dirname(navigationProbe()),
			"BrokenCaller.cls",
		);
		fs.writeFileSync(
			broken,
			[
				"public class BrokenCaller {",
				"    public static Integer go() {",
				"        return NavigationProbe.start();",
				"    }",
				"    public void bad() {",
				"        if (x { }",
				"    }",
				"}",
				"",
			].join("\n"),
		);
		try {
			// Kind Null: VS Code shows the row, and it does not read as a method.
			const marker =
				"Null Callers may be missing (1 call in types with syntax errors) NavigationProbe.cls:27 <- ";
			const calls = await poll(
				() => probeCallHierarchy("start() {"),
				({ incoming }) => incoming.includes(marker),
				60_000,
			);
			assert.deepStrictEqual(calls.incoming, [marker]);
		} finally {
			fs.rmSync(broken, { force: true });
		}
	});
});
