import { describe, expect, it } from "vitest";
import { ApexTypeMapper } from "../../../core/src/typings/apex-types";
import { createWorkspace } from "./host";

describe("map types", () => {
	const map = (apexType: string) => {
		const ws = createWorkspace();
		return new ApexTypeMapper(ws.apex, ws.sobjects).map(apexType, "/a/X.cls");
	};

	it("types the values of a map, whatever its key holds", () => {
		expect(map("Map<Id, Integer>")).toBe("Record<string, number>");
		expect(map("Map<Map<Id, String>, Integer>")).toBe("Record<string, number>");
		expect(map("System.Map<List<Map<Id, Id>>, Map<String, Boolean>>")).toBe(
			"Record<string, Record<string, boolean>>",
		);
		expect(map("List<Map<Map<Id, Id>, String>>")).toBe(
			"Record<string, string>[]",
		);
	});

	it("gives no map for a name without both type arguments", () => {
		expect(map("Map<Id>")).toBe("any");
		expect(map("Map<Map<Id, String>>")).toBe("any");
	});
});
