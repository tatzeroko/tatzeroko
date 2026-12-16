import { describe, expect, it } from "vitest";
import { soqlAt } from "../src/index/soql";

/** What `|` (placed before a name's last character) points at. */
function at(source: string) {
	const offset = source.indexOf("|");
	return soqlAt(source.replace("|", ""), offset);
}

describe("names in inline SOQL", () => {
	it("reads field paths against the queried object", () => {
		expect(at("x = [SELECT Na|me FROM Account];")).toEqual({
			kind: "field",
			object: "Account",
			path: ["Name"],
			segment: 0,
		});
		expect(
			at("x = [select Id, Owner.Manager.Na|me from Contact where Id != null];"),
		).toMatchObject({
			object: "Contact",
			path: ["Owner", "Manager", "Name"],
			segment: 2,
		});
		expect(
			at("x = [SELECT Id FROM Contact WHERE Acc|ount.Name = 'a']"),
		).toMatchObject({
			path: ["Account", "Name"],
			segment: 0,
		});
		expect(
			at("x = [SELECT Id FROM Order__c ORDER BY Total__|c DESC]"),
		).toMatchObject({
			object: "Order__c",
			path: ["Total__c"],
		});
		// Inside functions, and with the object's alias.
		expect(at("x = [SELECT COUNT(I|d) FROM Account]")).toMatchObject({
			path: ["Id"],
		});
		expect(at("x = [SELECT a.Na|me FROM Account a]")).toMatchObject({
			object: "Account",
			path: ["Name"],
			segment: 0,
		});
	});

	it("reads child-relationship subqueries through their parent", () => {
		const query =
			"x = [SELECT Id, (SELECT Na|me, Owner.Id FROM Kids__r WHERE Total__c > 1) FROM Order__c]";
		expect(at(query)).toEqual({
			kind: "field",
			object: "Kids__r",
			parent: "Order__c",
			path: ["Name"],
			segment: 0,
		});
		expect(
			at("x = [SELECT Id, (SELECT Id FROM Kid|s__r) FROM Order__c]"),
		).toEqual({
			kind: "relationship",
			parent: "Order__c",
			relationship: "Kids__r",
		});
	});

	it("opens a frame for a child subquery, however deep its WHERE nests", () => {
		const outer =
			"x = [SELECT |Name, (SELECT LastName FROM Contacts WHERE (Email != null AND (Title = 'CEO' OR Title = 'CFO'))) FROM Account]";
		expect(at(outer)).toMatchObject({
			kind: "field",
			object: "Account",
			path: ["Name"],
		});
		// The subquery's own frame, not the outer query's depth, delimits it.
		expect(
			at(
				"x = [SELECT Name, (SELECT |LastName FROM Contacts WHERE (Email != null AND (Title = 'CEO' OR Title = 'CFO'))) FROM Account]",
			),
		).toEqual({
			kind: "field",
			object: "Contacts",
			parent: "Account",
			path: ["LastName"],
			segment: 0,
		});
		expect(
			at(
				"x = [SELECT Name, (SELECT LastName FROM Contacts WHERE (Email != null AND (|Title = 'CEO' OR Title = 'CFO'))) FROM Account]",
			),
		).toMatchObject({ object: "Contacts", parent: "Account", path: ["Title"] });
		// A sibling after the nested WHERE still reads the outer object.
		expect(
			at(
				"x = [SELECT Name, (SELECT Id FROM Contacts WHERE (Email != null AND (Title = 'CEO'))), (SELECT |LastName FROM Contacts) FROM Account]",
			),
		).toEqual({
			kind: "field",
			object: "Contacts",
			parent: "Account",
			path: ["LastName"],
			segment: 0,
		});
	});

	it("reads a dotted FROM as the parent's child relationship", () => {
		// `FROM Account.Contacts` names the parent object and the relationship.
		expect(
			at(
				"x = [SELECT Id, (SELECT LastNa|me FROM Account.Contacts) FROM Account]",
			),
		).toEqual({
			kind: "field",
			object: "Contacts",
			parent: "Account",
			path: ["LastName"],
			segment: 0,
		});
		expect(
			at(
				"x = [SELECT Id, (SELECT LastName FROM Account.Cont|acts) FROM Account]",
			),
		).toEqual({
			kind: "relationship",
			parent: "Account",
			relationship: "Contacts",
		});
		expect(
			at(
				"x = [SELECT Id, (SELECT LastName FROM Accou|nt.Contacts) FROM Account]",
			),
		).toEqual({ kind: "object", object: "Account" });
		// A plain FROM keeps reading the object's own fields.
		expect(at("x = [SELECT Na|me FROM Account]")).toEqual({
			kind: "field",
			object: "Account",
			path: ["Name"],
			segment: 0,
		});
	});

	it("answers a dotted FROM only where it names the outer object", () => {
		// Touching the end of the parent part counts, as elsewhere.
		expect(
			at(
				"x = [SELECT Id, (SELECT Id FROM Invoice__|c.Lines__r) FROM Invoice__c]",
			),
		).toEqual({ kind: "object", object: "Invoice__c" });
		expect(
			at(
				"x = [SELECT Id, (SELECT Id FROM Invoice__c|.Lines__r) FROM Invoice__c]",
			),
		).toEqual({ kind: "object", object: "Invoice__c" });
		// Another parent than the outer query's, or the outer alias, whose use
		// there is not established: nothing, rather than a guess.
		for (const source of [
			"x = [SELECT Id, (SELECT Quantity__|c FROM Invoice__c.Lines__r) FROM Account]",
			"x = [SELECT Id, (SELECT Quantity__|c FROM i.Lines__r) FROM Invoice__c i]",
			// Spaces around the dot, or a dot with nothing after it yet.
			"x = [SELECT Id, (SELECT Quantity__|c FROM Invoice__c . Lines__r) FROM Invoice__c]",
			"x = [SELECT Quantity__|c FROM Invoice__c.]",
		]) {
			expect(at(source), source).toEqual({ kind: "other" });
		}
		// The parent is compared ignoring case.
		expect(
			at(
				"x = [SELECT Id, (SELECT Quantity__|c FROM invoice__c.Lines__r) FROM Invoice__c]",
			),
		).toMatchObject({ object: "Lines__r", parent: "invoice__c" });
	});

	it("reads queries through comments, and subqueries by bracket depth", () => {
		expect(at("x = [ /* q */ SELECT Na|me FROM Account];")).toMatchObject({
			object: "Account",
			path: ["Name"],
		});
		expect(
			at("x = [SELECT Na|me /* from Contact */ FROM Account];"),
		).toMatchObject({ object: "Account" });
		expect(
			at(
				"x = [SELECT Id, (SELECT Id FROM Lines__r WHERE (A > 1 AND (B < 9))) FROM Invoice__c WHERE Amou|nt__c > 0];",
			),
		).toMatchObject({ object: "Invoice__c", path: ["Amount__c"] });
		// A field name with a dot left over is not a path yet.
		expect(at("x = [SELECT Owner|. FROM Account];")).toEqual({
			kind: "other",
		});
	});

	it("reads the object after FROM, and objects of semi-joins", () => {
		expect(at("x = [SELECT Id FROM Accou|nt]")).toEqual({
			kind: "object",
			object: "Account",
		});
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Id IN (SELECT Accoun|tId FROM Contact)]",
			),
		).toMatchObject({ object: "Contact", path: ["AccountId"] });
	});

	it("leaves Apex to Apex, and answers nothing where the object is unclear", () => {
		// Bind expressions are Apex.
		expect(
			at("x = [SELECT Id FROM Account WHERE Name = :na|me]"),
		).toBeUndefined();
		expect(
			at("x = [SELECT Id FROM Account WHERE Id IN :acc.Ids|s]"),
		).toBeUndefined();
		// Outside any query.
		expect(at("String na|me = 'x';")).toBeUndefined();
		expect(at("list[i|]; Integer[] a = new Integer[] { 1 };")).toBeUndefined();
		// Polymorphic fields: not resolved here.
		expect(
			at("x = [SELECT TYPEOF What WHEN Account THEN Na|me END FROM Event]"),
		).toEqual({ kind: "other" });
		// Strings, keywords and aliases of aggregates are not fields.
		expect(at("x = [SELECT Id FROM Account WHERE Name = 'Na|me']")).toEqual({
			kind: "other",
		});
		expect(at("x = [SELECT COUNT(Id) tota|l FROM Account]")).toEqual({
			kind: "other",
		});
		expect(at("x = [SELECT Id FROM Account LIMI|T 1]")).toEqual({
			kind: "other",
		});
		// SOSL is another language.
		expect(
			at("x = [FIND 'a' IN ALL FIELDS RETURNING Accou|nt(Name)]"),
		).toBeUndefined();
	});
	it("ends a query at its own closing bracket", () => {
		const industry = {
			kind: "field",
			object: "Account",
			path: ["Industry"],
			segment: 0,
		};
		// A bracket in a string, after an escaped quote, or in a comment.
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Name = 'a]b' AND Industr|y = 'c'];",
			),
		).toEqual(industry);
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Name = 'it\\'s ]' AND Industr|y = 'c'];",
			),
		).toEqual(industry);
		expect(at("x = [SELECT Id, /* ] */ Industr|y FROM Account];")).toEqual(
			industry,
		);
		// Indexed binds, nested too, before more fields and a FROM.
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Id = :ids[0] AND Industr|y = 'c'];",
			),
		).toEqual(industry);
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Id = :a[b[0]] AND Industr|y = 'c'];",
			),
		).toEqual(industry);
		expect(
			at(
				"x = [SELECT Id, (SELECT Id FROM Contacts WHERE Id = :ids[0] AND Emai|l != null) FROM Account];",
			),
		).toEqual({
			kind: "field",
			object: "Contacts",
			path: ["Email"],
			segment: 0,
			parent: "Account",
		});
		// Brackets in Apex after the query are not the query's.
		expect(at("x = [SELECT Id FROM Account]; y = ar|r[0];")).toBeUndefined();
	});

	it("leaves whole bind expressions to Apex", () => {
		for (const source of [
			"x = [SELECT Id FROM Account WHERE Id = :ids[id|x] AND Name = 'a'];",
			"x = [SELECT Id FROM Account WHERE Id = :a[b|[0]] AND Name = 'a'];",
			"x = [SELECT Id FROM Account WHERE Id = :recs[i].I|d AND Name = 'a'];",
			"x = [SELECT Id FROM Account WHERE Id = :m.get(ke|y) AND Name = 'a'];",
			"x = [SELECT Id FROM Account WHERE Name = :(a + |b) AND Phone = '1'];",
			"x = [SELECT Id FROM Account WHERE Name = : acc.Na|me];",
			"x = [SELECT Id FROM Account WHERE Id in: acc|Ids];",
			"x = [SELECT Id FROM Account WHERE Id =: accI|d];",
			// An inline query in a bind, read for a field, as Apex documents.
			"x = [SELECT Id FROM Account WHERE Name = :[SELECT Name FROM Account WHERE Id = :A.Id].Nam|e];",
		]) {
			expect(at(source), source).toBeUndefined();
		}
		// What follows a bind is the query's again; a date literal is no bind.
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Name = :(a + b) AND Phon|e = '1'];",
			),
		).toMatchObject({ path: ["Phone"] });
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE CreatedDate = LAST_N_DAYS:7 AND Nam|e = 'a'];",
			),
		).toMatchObject({ path: ["Name"] });
	});

	it("finds queries whatever the case and spacing of SELECT", () => {
		for (const source of [
			"x = [select Na|me from Account];",
			"x = [SeLeCt Na|me FrOm Account];",
			"x = [  SELECT Na|me FROM Account];",
			"x = [\n\t\tSELECT\n\t\t\tNa|me\n\t\tFROM Account\n\t];",
			"x = [\r\nSELECT Na|me\r\nFROM Account];",
		]) {
			expect(at(source), source).toMatchObject({ path: ["Name"] });
		}
		// The inline query in a bind is a query of its own.
		expect(
			at(
				"x = [SELECT Id FROM Contact WHERE Name = :[SELECT Na|me FROM Account LIMIT 1].Name AND Email = 'e'];",
			),
		).toMatchObject({ object: "Account", path: ["Name"] });
		expect(
			at(
				"x = [SELECT Id FROM Contact WHERE Name = :[SELECT Name FROM Account LIMIT 1].Name AND Emai|l = 'e'];",
			),
		).toMatchObject({ object: "Contact", path: ["Email"] });
		// Not a query: SELECT is part of a longer word.
		expect(at("x = [Selected|Ids[0]];")).toBeUndefined();
	});

	it("reads inline queries, not query text in a string", () => {
		// Query text in an Apex string.
		expect(
			at("Database.query('[SELECT Na|me FROM Account]');"),
		).toBeUndefined();
		// A string left open runs to the end of its line, not of the query.
		expect(
			at("x = [SELECT Id, Na|me\n FROM Account\n WHERE Name = 'a\n];"),
		).toMatchObject({ path: ["Name"] });
	});

	it("reads an unclosed query up to the end of its statement", () => {
		const name = {
			kind: "field",
			object: "Account",
			path: ["Name"],
			segment: 0,
		};
		expect(at("x = [SELECT Na|me FROM Account")).toEqual(name);
		expect(at("x = [SELECT Id, Owner.Na|me FROM Account WHERE")).toMatchObject({
			object: "Account",
			path: ["Owner", "Name"],
			segment: 1,
		});
		// A later group in the statement (`arr[0]`) is not the query's close.
		expect(
			at("x = [SELECT Id, Na|me FROM Account WHERE \ny = arr[0];"),
		).toEqual(name);
		// After the statement's `;`, Apex is not the query's.
		expect(
			at("x = [SELECT Id FROM Account\n; String na|me = 'x';"),
		).toBeUndefined();
		// A query after the statement is read as usual.
		expect(
			at("x = [SELECT Id FROM Account\n; y = [SELECT Na|me FROM Contact];"),
		).toMatchObject({ object: "Contact", path: ["Name"] });
		// Without FROM the object is undecided, as in a closed query.
		expect(at("x = [SELECT Na|me")).toEqual({ kind: "other" });
		// The control: a closed query answers as before.
		expect(at("x = [SELECT Na|me FROM Account];")).toEqual(name);
	});

	it("ends an unclosed query where Apex resumes: the next member or statement", () => {
		// Found by the editing study: the next member's header is not the query's.
		const member = (header: string) =>
			`class C {\n void a() {\n  x = [SELECT Name FROM Account\n\n  ${header} {\n  }\n}`;
		for (const header of [
			"@IsTest\n  static void na|me()",
			"public void na|me()",
			"private static List<Account> na|me(Id id)",
			"global class Na|me",
			"@AuraEnabled(cacheable=true)\n  public static Integer na|me",
		]) {
			expect(at(member(header)), header).toBeUndefined();
		}
		// Nothing typed after SELECT yet, and a doc comment before the member.
		expect(
			at(
				"class C {\n void a() {\n  x = [SELECT\n\n  /** Doc. */\n  public static List<Account> na|me(String s) {\n  }\n}",
			),
		).toBeUndefined();
		// The query's own names are read as before, and a modifier after the
		// object is no alias of it.
		expect(
			at(member("public void name()").replace("Name F", "Na|me F")),
		).toEqual({
			kind: "field",
			object: "Account",
			path: ["Name"],
			segment: 0,
		});
		// The next statement, without a `;` before it.
		for (const next of [
			"if (n|ame) {",
			"return na|me;",
			"for (Account na|me : xs) {",
			"insert na|me;",
		]) {
			expect(
				at(`void a() {\n  x = [SELECT Name FROM Account WHERE\n  ${next}`),
				next,
			).toBeUndefined();
		}
	});

	it("reads on through what a query shares with Apex while it is unclosed", () => {
		const name = {
			kind: "field",
			object: "Account",
			path: ["Name"],
			segment: 0,
		};
		// A bind's operand, its initializer braces included.
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Id IN :new Set<Id>{a} AND Na|me = 'a'",
			),
		).toEqual(name);
		expect(
			at("x = [SELECT Id FROM Account WHERE Id = :this.id AND Na|me = 'a'"),
		).toEqual(name);
		// `null`, `true`, `false`, and `FOR UPDATE`, `FOR VIEW`.
		expect(
			at("x = [SELECT Id FROM Account WHERE Parent.Id = null AND Na|me = 'a'"),
		).toEqual(name);
		expect(
			at("x = [SELECT Id FROM Account WHERE IsDeleted = false AND Na|me = 'a'"),
		).toEqual(name);
		expect(
			at("x = [SELECT Id FROM Account WHERE Na|me = 'a' FOR UPDATE"),
		).toEqual(name);
		// A bind's initializer whose `}` is still missing pairs with a later
		// block's: the query ends where Apex resumes inside it, and the closed
		// query after that is read on its own.
		const unclosedInitializer =
			"void a() {\n  x = [SELECT Id FROM Account WHERE Id IN :new Set<Id>{\n  if (x.isEmpty()) {\n   return;\n  }\n  y = [SELECT Na|me FROM Contact];\n}";
		expect(at(unclosedInitializer)).toEqual({
			kind: "field",
			object: "Contact",
			path: ["Name"],
			segment: 0,
		});
		// A modifier inside a body is not a member: `final` declares a local.
		expect(
			at(
				"x = [SELECT Id FROM Account WHERE Na|me = 'a'\n  final Integer y = 1;",
			),
		).toEqual(name);
	});

	it("does not guess inside an unclosed subquery or an unclosed bind", () => {
		expect(
			at("x = [SELECT Id, (SELECT LastNa|me FROM Contacts FROM Account];"),
		).toBeUndefined();
		// An unclosed bind index pairs with the query's bracket: still nothing.
		expect(
			at("x = [SELECT Id FROM Account WHERE Id = :ids[ AND Nam|e = 'a'];"),
		).toBeUndefined();
	});
});
