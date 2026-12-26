import { describe, expect, it } from "vitest";
import { metadataLinks } from "../src";

/** Links as `target written-text`, with ? when not certain. */
const links = (path: string, text: string) =>
	metadataLinks(path, text).map(
		(link) =>
			`${link.target} ${text.slice(link.offset, link.offset + link.length)}${link.certain ? "" : " ?"}`,
	);

const layout = "/w/layouts/Account-Account Layout.layout-meta.xml";
const section =
	"<layoutSections><layoutColumns><layoutItems><field>Foo__c</field></layoutItems></layoutColumns></layoutSections>";
const relatedList =
	"<fields>NAME</fields><relatedList>Child__c.Parent__c</relatedList>";

const flowPath = "/w/flows/F.flow-meta.xml";
const lookup =
	"<recordLookups><name>Find</name><object>Account</object><filters><field>Name</field></filters>";
const choices =
	"<dynamicChoiceSets><name>Contacts</name><object>Contact</object><filters><field>Email</field></filters></dynamicChoiceSets>";

// Issue #83: with unbalanced tags the element stack no longer says which
// element a field is in, so a field's object is not known from its nesting.
describe("metadataLinks with unbalanced tags", () => {
	it("reads a well-formed layout's fields on the layout's object and related lists' on the child", () => {
		expect(
			links(
				layout,
				`<Layout><relatedLists>${relatedList}</relatedLists>${section}</Layout>`,
			),
		).toEqual([
			"field:child__c.parent__c Child__c.Parent__c",
			"field:account.foo__c Foo__c",
			"field:child__c.name NAME",
		]);
	});

	it("does not put a layout's fields on a related list's object when </relatedLists> is missing", () => {
		expect(
			links(layout, `<Layout><relatedLists>${relatedList}${section}</Layout>`),
		).toEqual([
			"field:child__c.parent__c Child__c.Parent__c",
			"field:*.name NAME ?",
			"field:*.foo__c Foo__c ?",
		]);
	});

	it("reads a layout being typed, with elements still open at its end, as written", () => {
		expect(
			links(
				layout,
				`<Layout><relatedLists>${relatedList}</relatedLists><layoutSections><layoutColumns><layoutItems><field>Foo__c</field>`,
			),
		).toEqual([
			"field:child__c.parent__c Child__c.Parent__c",
			"field:account.foo__c Foo__c",
			"field:child__c.name NAME",
		]);
		expect(links(layout, `<Layout><relatedLists>${relatedList}`)).toEqual([
			"field:child__c.parent__c Child__c.Parent__c",
			"field:child__c.name NAME",
		]);
	});

	it("does not put a related list's fields on the layout's object when <relatedLists> is missing", () => {
		expect(
			links(layout, `<Layout>${relatedList}</relatedLists>${section}</Layout>`),
		).toEqual([
			"field:*.name NAME ?",
			"field:child__c.parent__c Child__c.Parent__c",
			"field:*.foo__c Foo__c ?",
		]);
	});

	it("reads a well-formed flow's record fields on the record's object", () => {
		expect(
			links(flowPath, `<Flow>${lookup}</recordLookups>${choices}</Flow>`),
		).toEqual([
			"object:account Account",
			"object:contact Contact",
			"field:account.name Name",
		]);
	});

	it("does not put a flow's fields on an unclosed record element's object", () => {
		expect(links(flowPath, `<Flow>${lookup}${choices}</Flow>`)).toEqual([
			"object:account Account",
			"object:contact Contact",
			"field:*.name Name ?",
			"field:*.email Email ?",
		]);
	});

	it("does not name a related list's object when a bad merge joined two lists into one", () => {
		expect(
			links(
				layout,
				"<Layout><relatedLists><fields>Alpha__c</fields><relatedList>A__c.Parent__c</relatedList><fields>Beta__c</fields><relatedList>B__c.Parent__c</relatedList></relatedLists></Layout>",
			),
		).toEqual([
			"field:a__c.parent__c A__c.Parent__c",
			"field:b__c.parent__c B__c.Parent__c",
			"field:*.alpha__c Alpha__c ?",
			"field:*.beta__c Beta__c ?",
		]);
	});

	it("does not name a flow record's object when a bad merge joined two records into one", () => {
		expect(
			links(
				flowPath,
				"<Flow><recordLookups><name>Find</name><object>Account</object><filters><field>Name</field></filters><object>Contact</object></recordLookups></Flow>",
			),
		).toEqual([
			"object:account Account",
			"object:contact Contact",
			"field:*.name Name ?",
		]);
	});

	it("keeps a field's object in an unbalanced file without related lists, where nesting cannot change it", () => {
		expect(
			links(
				"/w/objects/Account/listViews/All.listView-meta.xml",
				"<ListView><columns>Foo__c</columns></filterScope><columns>Bar__c</columns></ListView>",
			),
		).toEqual(["field:account.foo__c Foo__c", "field:account.bar__c Bar__c"]);
	});

	it("keeps links that do not depend on nesting certain", () => {
		expect(
			links(
				flowPath,
				"<Flow><actionCalls><actionName>Svc</actionName><actionType>apex</actionType><apexClass>Other</apexClass></Flow>",
			),
		).toEqual(["class:svc Svc", "class:other Other"]);
		expect(
			links(
				"/w/permissionsets/P.permissionset-meta.xml",
				"<PermissionSet><classAccesses><apexClass>Svc</apexClass><fieldPermissions><field>Account.A__c</field></fieldPermissions></PermissionSet>",
			),
		).toEqual(["class:svc Svc", "field:account.a__c Account.A__c"]);
	});
});

// Issue #280: a quick action's fields belong to the record it creates or
// edits, which `<targetObject>` names when the action has one.
describe("metadataLinks of quick actions", () => {
	const action = (path: string, target: string) =>
		links(
			`/w/quickActions/${path}.quickAction-meta.xml`,
			`<QuickAction><quickActionLayout><quickActionLayoutColumns><quickActionLayoutItems><field>Role__c</field></quickActionLayoutItems></quickActionLayoutColumns></quickActionLayout>${target}</QuickAction>`,
		);

	it("puts an object-specific create action's fields on its target object", () => {
		expect(
			action(
				"Account.New_Affiliation",
				"<targetObject>Affiliation__c</targetObject><type>Create</type>",
			),
		).toEqual([
			"field:affiliation__c.role__c Role__c",
			"object:affiliation__c Affiliation__c",
		]);
	});

	it("puts an update action's fields on the object its file is named after", () => {
		expect(action("Account.Quick_Update", "<type>Update</type>")).toEqual([
			"field:account.role__c Role__c",
		]);
	});

	it("puts a global create action's fields on its target object", () => {
		expect(
			action(
				"NewContact",
				"<targetObject>Contact</targetObject><type>Create</type>",
			),
		).toEqual(["field:contact.role__c Role__c", "object:contact Contact"]);
	});

	it("reads the target object as written, not from a comment", () => {
		expect(
			action(
				"Account.New_Contact",
				"<!-- <targetObject>Lead</targetObject> --><targetObject> Contact </targetObject>",
			),
		).toEqual(["field:contact.role__c Role__c", "object:contact Contact"]);
		expect(
			action(
				"Account.New_Contact",
				"<targetObject>Contact</targetObject><targetObject>contact</targetObject>",
			),
		).toEqual([
			"field:contact.role__c Role__c",
			"object:contact Contact",
			"object:contact contact",
		]);
	});

	it("leaves the fields' object open when the target object cannot be read", () => {
		expect(
			action("Account.New_Contact", "<targetObject >Contact</targetObject>"),
		).toEqual(["field:*.role__c Role__c ?", "object:contact Contact"]);
		expect(
			action(
				"Account.New_Contact",
				"<targetObject>Contact</targetObject><targetObject>Foo-Bar</targetObject>",
			),
		).toEqual(["field:*.role__c Role__c ?", "object:contact Contact"]);
	});

	it("leaves the fields' object open when two different targets are named", () => {
		expect(
			action(
				"Account.New_Thing",
				"<targetObject>A__c</targetObject><targetObject>B__c</targetObject>",
			),
		).toEqual([
			"field:*.role__c Role__c ?",
			"object:a__c A__c",
			"object:b__c B__c",
		]);
	});
});

// A workflow's cross-object field update: `targetObject` is the child's
// relationship field to the parent, and the updated field is the parent's
// (Metadata API, WorkflowFieldUpdate).
describe("metadataLinks of workflow field updates", () => {
	const workflow = (updates: string) =>
		links(
			"/w/workflows/Volunteer_Hours__c.workflow-meta.xml",
			`<Workflow>${updates}</Workflow>`,
		);

	it("puts a field update's field on the workflow's object", () => {
		expect(
			workflow(
				"<fieldUpdates><field>Status__c</field><name>Set</name><operation>Literal</operation></fieldUpdates>",
			),
		).toEqual(["field:volunteer_hours__c.status__c Status__c"]);
	});

	it("leaves a cross-object update's field open and links its relationship field", () => {
		expect(
			workflow(
				"<fieldUpdates><field>Volunteer_Status__c</field><name>Set</name><targetObject>Contact__c</targetObject></fieldUpdates><fieldUpdates><field>Hours__c</field><name>Other</name></fieldUpdates>",
			),
		).toEqual([
			"field:*.volunteer_status__c Volunteer_Status__c ?",
			"field:volunteer_hours__c.contact__c Contact__c",
			"field:volunteer_hours__c.hours__c Hours__c",
		]);
	});

	it("reads an update left open from the update nested in it", () => {
		expect(
			workflow(
				"<fieldUpdates><field>Own__c</field><name>a</name><fieldUpdates><field>Parent__c</field><name>b</name><targetObject>Contact__c</targetObject></fieldUpdates>",
			),
		).toEqual([
			"field:volunteer_hours__c.own__c Own__c",
			"field:*.parent__c Parent__c ?",
			"field:volunteer_hours__c.contact__c Contact__c",
		]);
	});

	it("drops a target that is not a field name", () => {
		expect(
			workflow(
				"<fieldUpdates><targetObject>Contact.Id</targetObject><field>Status__c</field><name>a</name></fieldUpdates>",
			),
		).toEqual(["field:*.status__c Status__c ?"]);
	});
});

// Issue #334: a field's uses in reports, report types and record types.
describe("metadataLinks of reports", () => {
	const report = "/w/reports/F/R.report-meta.xml";
	const reportType = "/w/reportTypes/Cases.reportType-meta.xml";
	const column = (field: string, table: string) =>
		`<columns><field>${field}</field><table>${table}</table></columns>`;

	it("reads a column that names its object as that object's field", () => {
		expect(
			links(
				report,
				"<Report><columns><field>Case__c.Key__c</field></columns><groupingsDown><field>Account.Code__c</field></groupingsDown><filter><criteriaItems><column>Case__c.Key__c</column><columnToColumn>true</columnToColumn><value>Case__c.Other__c</value></criteriaItems></filter><timeFrameFilter><dateColumn>Case__c.Due__c</dateColumn></timeFrameFilter></Report>",
			),
		).toEqual([
			"field:case__c.key__c Case__c.Key__c",
			"field:account.code__c Account.Code__c",
			"field:case__c.key__c Case__c.Key__c",
			"field:case__c.other__c Case__c.Other__c",
			"field:case__c.due__c Case__c.Due__c",
		]);
	});

	it("leaves a field's object open where the column does not name it", () => {
		expect(
			links(
				report,
				"<Report><columns><field>Case__c.Parent__c.Key__c</field></columns><columns><field>Case__c$Key__c</field></columns><columns><field>Parent__r.Key__c</field></columns><aggregates><calculatedFormula>Case__c.Key__c:SUM * 2</calculatedFormula></aggregates></Report>",
			),
		).toEqual([
			"field:*.key__c Key__c ?",
			// An object's name is a custom name too.
			"field:*.case__c Case__c ?",
			"field:*.key__c Key__c ?",
			"field:*.key__c Key__c ?",
			"field:*.key__c Key__c ?",
		]);
	});

	it("reads no field from a filter's value or a standard column", () => {
		expect(
			links(
				report,
				"<Report><columns><field>ACCOUNT.NAME</field></columns><filter><criteriaItems><column>CREATED_DATE</column><value>Case__c.Key__c</value></criteriaItems></filter></Report>",
			),
		).toEqual([]);
	});

	it("reads the lookup a report's type joins on", () => {
		expect(
			links(
				report,
				"<Report><reportType>CustomEntity$Case__c@Case__c.Parent__c</reportType></Report>",
			),
		).toEqual(["field:case__c.parent__c Case__c.Parent__c"]);
	});

	it("puts a report type's column on its table", () => {
		expect(
			links(
				reportType,
				`<ReportType><baseObject>Case__c</baseObject><sections>${column("Key__c", "Case__c")}${column("Key__c", "Case__c.Lines__r")}${column("Parent__c.Code__c", "Case__c")}</sections></ReportType>`,
			),
		).toEqual([
			"object:case__c Case__c",
			"field:case__c.key__c Key__c",
			"field:*.key__c Key__c ?",
			"field:case__c.parent__c Parent__c",
			"field:*.code__c Code__c ?",
		]);
	});

	it("leaves a report type column's object open in an unbalanced file", () => {
		expect(
			links(
				reportType,
				"<ReportType><sections><columns><field>Key__c</field><table>Case__c</table></sections></ReportType>",
			),
		).toEqual(["field:*.key__c Key__c ?"]);
	});

	it("reads the picklists a record type restricts", () => {
		expect(
			links(
				"/w/objects/Case__c/recordTypes/A.recordType-meta.xml",
				"<RecordType><picklistValues><picklist>Key__c</picklist></picklistValues></RecordType>",
			),
		).toEqual(["field:case__c.key__c Key__c"]);
	});
});
