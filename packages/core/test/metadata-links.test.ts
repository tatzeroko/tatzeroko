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
